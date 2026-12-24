<?php

declare(strict_types=1);

namespace Drupal\cinatra;

use Drupal\Component\Serialization\PhpSerialize;
use Drupal\Core\Config\ConfigFactoryInterface;
use Drupal\Core\Database\Connection;
use Drupal\Core\Entity\EntityTypeManagerInterface;
use Drupal\Core\KeyValueStore\DatabaseStorage;
use Drupal\node\NodeInterface;
use GuzzleHttp\ClientInterface;
use Psr\Log\LoggerInterface;
use Symfony\Component\HttpFoundation\RequestStack;

/**
 * Node-publish webhook emitter onto cinatra's GENERIC inbound-webhook route.
 *
 * When a node transitions into the published state this emits a signed
 * `node_published` event to the connected Cinatra instance so the agent can
 * react to newly-published content — the Drupal twin of the WordPress
 * plugin's publish emitter (cinatra-ai/cinatra#974, drupal-module#72).
 *
 * WIRE CONTRACT (pinned to the cinatra generic inbound-webhook facility,
 * cinatra#340/#974):
 * - TARGET   : {base}/webhook/cinatra-ai/drupal-mcp-connector/node-published/
 *              {webhook_binding_id} — the host-owned generic route. The
 *              binding id is SERVER-ISSUED, returned by the connect exchange
 *              together with the signing secret (a paired write), and carries
 *              the connected-site identity on the cinatra side. The transport
 *              base resolves through ServerBase (the validated
 *              CINATRA_BASE_URL container override) and the POST is gated by
 *              the SSRF-safe Ssrf::isAllowedUrl with redirect-following
 *              disabled — never an operator-entered arbitrary target URL.
 * - SIGNING  : Standard-Webhooks. The stored `whsec_` secret is base64-decoded
 *              (after the prefix strip) into the HMAC key; the signed content
 *              is "{webhook-id}.{webhook-timestamp}.{body}" and the header set
 *              is webhook-id / webhook-timestamp / webhook-signature
 *              ("v1,<base64(hmac-sha256)>"). There is NO legacy
 *              `X-Cinatra-Sig-256` arm: Drupal has no field-deployed legacy
 *              fleet, so this module signs Standard-Webhooks from day one.
 * - PAYLOAD  : the exact strict schema the drupal-mcp-connector handler
 *              re-validates — { event:"node_published", nodeId:int>0,
 *              nodeType:string, title:string, url?:string, siteUrl:string,
 *              issuedAt:string }. `nodeId` casts Drupal's numeric-string
 *              $node->id(), exactly as the WordPress plugin casts
 *              (int) $post->ID. The body is JSON-encoded ONCE and the same
 *              exact bytes are signed and sent.
 * - IDEMPOTENCY: webhook-id is STABLE per publish event: it is derived from the
 *              instance id, node id, language, revision id and a random token
 *              drawn when the event is captured. A retried delivery
 *              carries the same id, so the host's idempotency ledger dedupes
 *              it; publishing the same revision again has its own token, so
 *              that event is not mistaken for a retry. The host treats the id
 *              as opaque.
 *
 * COMMITTED STATE: an event reports the state its own transaction committed. It
 * is captured inside that transaction, after each save of the node from the
 * publish on, and the last capture that was not rolled back is sent after the
 * commit (see deferEmitNodePublished()). A later transaction, of this or of
 * another request, does not change it.
 *
 * SAFETY: emission is deferred to a shutdown callback so the transport can
 * never block or fail the node save itself (codex: a synchronous 4s POST
 * inside a node-save hook is user-visible latency; under PHP-FPM the response
 * is flushed before shutdown callbacks run). Every failure path is quiet and
 * logs only fixed text plus an HTTP status — never the secret, signature,
 * body, or title.
 */
final class PublishWebhook {

  /**
   * The generic-route path for the drupal node-published hook.
   *
   * The trailing segment is the server-issued binding id, appended at build
   * time. Path segments before it are the connector package's vendor/slug and
   * the declared hook id (see the drupal-mcp-connector cinatra.webhooks
   * declaration).
   */
  private const HOOK_PATH = '/webhook/cinatra-ai/drupal-mcp-connector/node-published/';

  /**
   * Standard-Webhooks secret prefix, stripped before base64-decoding the key.
   */
  private const WHSEC_PREFIX = 'whsec_';

  /**
   * Transport timeout (seconds) for the fire-and-forget delivery.
   *
   * Mirrors the WordPress emitter's short cap. The POST runs in a shutdown
   * callback (after the response is flushed under PHP-FPM), so this bounds a
   * worker's tail time, not the user-visible save.
   */
  private const TIMEOUT_SECONDS = 4;

  /**
   * The key-value collection of the publish markers.
   */
  public const MARKER_COLLECTION = 'cinatra.publish_webhook';

  /**
   * The captures of the open root transaction, per node id, in save order.
   *
   * Each has the key of its marker row, the language its save published (NULL
   * when it published none) and, per language, the event to send (NULL when
   * that translation is not published). A capture that failed is NULL. Static
   * because every hook call builds its own emitter; the entry is taken out when
   * the root transaction ends.
   *
   * @var array<int, list<array{marker: string, published: string|null, emissions: array<string, array{url: string, body: string, messageId: string, secret: string}|null>}|null>>
   */
  private static array $pending = [];

  public function __construct(
    private readonly ClientInterface $httpClient,
    private readonly ConfigFactoryInterface $configFactory,
    private readonly LoggerInterface $logger,
    private readonly RequestStack $requestStack,
    private readonly ?Connection $database = NULL,
    private readonly ?EntityTypeManagerInterface $entityTypeManager = NULL,
  ) {
  }

  /**
   * Builds an emitter from the global container (for .module hook call sites).
   */
  public static function fromContainer(): self {
    return new self(
      \Drupal::httpClient(),
      \Drupal::configFactory(),
      \Drupal::logger('cinatra'),
      \Drupal::requestStack(),
      \Drupal::database(),
      \Drupal::entityTypeManager(),
    );
  }

  /**
   * Records a publish; its event is sent once the root transaction commits.
   *
   * Called for a save that moves the node into the published state. The save
   * runs inside a transaction, so nothing about it is final yet:
   * - This save and every later save or deletion of the node in the transaction
   *   (recordSave()) captures the stored default revision, read back inside the
   *   transaction. The last capture is the state that gets committed.
   * - Each capture has a marker row written in the same transaction. When a
   *   savepoint is rolled back, the markers of its captures go with it, and the
   *   capture before it is the last one again.
   * - After the commit (settle()) the last capture that still has its marker is
   *   sent as it is, if a publish is among the captures left and that capture
   *   is published. The page is not read again, so another transaction that
   *   commits in between cannot change or remove the event.
   * Several publishes of a node in one transaction give one event.
   *
   * The network call happens in a shutdown callback, so the node save is never
   * transport-blocked. A quiet no-op when the connection is not fully
   * configured.
   *
   * @param \Drupal\node\NodeInterface $node
   *   The node that just transitioned into the published state.
   */
  public function deferEmitNodePublished(NodeInterface $node): void {
    // fromContainer() always passes the database and the entity type manager.
    if ($this->database === NULL || $this->entityTypeManager === NULL || !$this->isConfigured()) {
      return;
    }
    $nid = (int) $node->id();
    $langcode = $node->language()->getId();
    if (!$this->database->inTransaction()) {
      $this->queue($this->storedEmissions($nid, [$langcode], bin2hex(random_bytes(16)))[$langcode]);
      return;
    }
    $this->database->transactionManager()->addPostTransactionCallback(function (bool $committed) use ($nid): void {
      $this->settle($nid, $committed);
    });
    $this->capture($nid, $langcode);
  }

  /**
   * Captures a save or deletion that follows a publish in the transaction.
   *
   * A no-op when the open transaction has not published the node.
   *
   * @param \Drupal\node\NodeInterface $node
   *   The node that was saved or deleted.
   */
  public function recordSave(NodeInterface $node): void {
    $nid = (int) $node->id();
    if (isset(self::$pending[$nid]) && $this->database?->inTransaction()) {
      $this->capture($nid, NULL);
    }
  }

  /**
   * Captures the stored state of a node and marks the capture.
   */
  private function capture(int $nid, ?string $published): void {
    if ($this->database === NULL) {
      return;
    }
    $langcodes = array_column(array_filter(self::$pending[$nid] ?? []), 'published');
    $langcodes[] = $published;
    try {
      $token = bin2hex(random_bytes(16));
      $emissions = $this->storedEmissions($nid, array_values(array_unique(array_filter($langcodes))), $token);
      $this->markers($this->database)->set($token, TRUE);
      self::$pending[$nid][] = [
        'marker' => $token,
        'published' => $published,
        'emissions' => $emissions,
      ];
    }
    catch (\Throwable) {
      // The state is unknown from here on, so settle() sends nothing.
      self::$pending[$nid][] = NULL;
    }
  }

  /**
   * Queues the event of a node when the root transaction has ended.
   *
   * Runs once per recorded publish; the first run takes all captures of the
   * node and the later ones find none. The save is over, so nothing may be
   * thrown here: it would report a committed save as failed.
   */
  private function settle(int $nid, bool $committed): void {
    $captures = self::$pending[$nid] ?? [];
    unset(self::$pending[$nid]);
    if (!$committed || $captures === [] || $this->database === NULL) {
      return;
    }
    $complete = array_values(array_filter($captures));
    if (count($complete) !== count($captures)) {
      $this->logger->warning('Cinatra publish webhook skipped: the published page could not be read.');
    }
    if ($complete === []) {
      return;
    }
    try {
      // Read with a query of its own: the key-value store reports a failed
      // read as "no rows", which would drop the event without a trace.
      $left = $this->database->select('key_value', 'k')
        ->fields('k', ['name'])
        ->condition('collection', self::MARKER_COLLECTION)
        ->condition('name', array_column($complete, 'marker'), 'IN')
        ->execute()
        ->fetchCol();
      $kept = array_values(array_filter($complete, static fn (array $capture): bool => in_array($capture['marker'], $left, TRUE)));
      if ($kept === []) {
        return;
      }
      if (count($complete) === count($captures)) {
        $last = $kept[count($kept) - 1];
        foreach (array_unique(array_filter(array_column($kept, 'published'))) as $langcode) {
          $this->queue($last['emissions'][$langcode] ?? NULL);
        }
      }
      $this->markers($this->database)->deleteMultiple($left);
    }
    catch (\Throwable) {
      // Fixed text only. A marker that stays is inert: only the request that
      // wrote it reads it.
      $this->logger->warning('Cinatra publish webhook: the publish markers could not be read or removed.');
    }
  }

  /**
   * Builds the events of a node from its stored default revision.
   *
   * @param int $nid
   *   The node id.
   * @param list<string> $langcodes
   *   The languages to report.
   * @param string $token
   *   The random token of the capture; part of the message ids.
   *
   * @return array<string, array{url: string, body: string, messageId: string, secret: string}|null>
   *   Per language the event, or NULL when the node or its translation is gone
   *   or not published.
   */
  private function storedEmissions(int $nid, array $langcodes, string $token): array {
    $emissions = array_fill_keys($langcodes, NULL);
    $storage = $this->entityTypeManager?->getStorage('node');
    if ($storage === NULL) {
      return $emissions;
    }
    // The query names the default revision. The caches are cleared before the
    // read, so it returns what this transaction stored, and after it, so a
    // revision that is rolled back later does not stay in them.
    $storage->resetCache([$nid]);
    $ids = $storage->getQuery()->accessCheck(FALSE)->condition('nid', $nid)->execute();
    $stored = $ids === [] ? NULL : $storage->loadRevision(array_key_first($ids));
    $storage->resetCache([$nid]);
    if (!$stored instanceof NodeInterface) {
      return $emissions;
    }
    foreach ($langcodes as $langcode) {
      if ($stored->hasTranslation($langcode) && $stored->getTranslation($langcode)->isPublished()) {
        $emissions[$langcode] = $this->buildEmission($stored->getTranslation($langcode), $token);
      }
    }
    return $emissions;
  }

  /**
   * Queues an event to be sent at request shutdown.
   *
   * @param array{url: string, body: string, messageId: string, secret: string}|null $emission
   *   The event, or NULL for none.
   */
  private function queue(?array $emission): void {
    if ($emission === NULL) {
      return;
    }
    drupal_register_shutdown_function(function () use ($emission): void {
      $this->send($emission);
    });
  }

  /**
   * Returns the store of the publish markers.
   *
   * Always the database, on the connection of the node save, whatever backend
   * the site uses for key-value data: a marker must roll back with its save.
   */
  private function markers(Connection $database): DatabaseStorage {
    return new DatabaseStorage(self::MARKER_COLLECTION, new PhpSerialize(), $database);
  }

  /**
   * Whether the instance URL, the signing secret and the binding id are set.
   */
  private function isConfigured(): bool {
    $config = $this->configFactory->get('cinatra.settings');
    return rtrim((string) $config->get('cinatra_url'), '/') !== ''
      && (string) $config->get('webhook_secret') !== ''
      && (string) $config->get('webhook_binding_id') !== '';
  }

  /**
   * Builds the signed-delivery inputs for a published node.
   *
   * Guards (each a quiet no-op, mirroring the WordPress emitter's quiet
   * bails): the instance URL, the webhook signing secret, and the
   * server-issued binding id must ALL be configured — the secret and binding
   * id are a pair written together by the connect exchange, so a partial
   * configuration means "webhooks not provisioned".
   *
   * @param \Drupal\node\NodeInterface $node
   *   The published node, as stored.
   * @param string $publishToken
   *   The random token drawn for this event; part of the message id.
   *
   * @return array{url: string, body: string, messageId: string, secret: string}|null
   *   The delivery inputs, or NULL when emission is not configured/possible.
   */
  public function buildEmission(NodeInterface $node, string $publishToken): ?array {
    if (!$this->isConfigured()) {
      return NULL;
    }
    $config = $this->configFactory->get('cinatra.settings');
    $configUrl = rtrim((string) $config->get('cinatra_url'), '/');
    $secret = (string) $config->get('webhook_secret');
    $bindingId = (string) $config->get('webhook_binding_id');

    // The site origin the payload reports (schema-required). Prefer the
    // current request; absent one (e.g. drush), fall back to the canonical
    // node URL's origin below — and bail quietly if neither is available.
    $siteUrl = '';
    $request = $this->requestStack->getCurrentRequest();
    if ($request !== NULL) {
      $siteUrl = $request->getSchemeAndHttpHost();
    }

    // Canonical absolute URL is OPTIONAL in the payload — omit it when it
    // cannot be generated rather than failing the emission.
    $url = NULL;
    try {
      $url = $node->toUrl('canonical', ['absolute' => TRUE])->toString();
    }
    catch (\Exception) {
      $url = NULL;
    }
    if ($siteUrl === '' && is_string($url) && $url !== '') {
      $parts = parse_url($url);
      if (is_array($parts) && isset($parts['scheme'], $parts['host'])) {
        $siteUrl = $parts['scheme'] . '://' . $parts['host']
          . (isset($parts['port']) ? ':' . $parts['port'] : '');
      }
    }
    if ($siteUrl === '') {
      return NULL;
    }

    $payload = [
      'event' => 'node_published',
      'nodeId' => (int) $node->id(),
      'nodeType' => $node->bundle(),
      'title' => (string) $node->label(),
      'siteUrl' => $siteUrl,
      'issuedAt' => date('c'),
    ];
    if (is_string($url) && $url !== '') {
      $payload['url'] = $url;
    }
    // Encode ONCE; the same exact bytes are signed and sent.
    $body = json_encode($payload);
    if (!is_string($body) || $body === '') {
      return NULL;
    }

    // STABLE per publish event: a retried delivery of the same event carries
    // the same webhook-id, so the host's idempotency ledger dedupes. The token
    // tells apart two publishes of the SAME revision (unpublish and publish
    // again in place), which the changed time cannot when both happen in one
    // second. Non-secret inputs only.
    $messageId = 'drupal-' . hash('sha256', implode(':', [
      (string) $config->get('instance_id'),
      $node->id(),
      $node->language()->getId(),
      $node->getRevisionId(),
      $publishToken,
    ]));

    $base = ServerBase::resolve($configUrl, $this->logger);
    return [
      'url' => rtrim($base, '/') . self::HOOK_PATH . rawurlencode($bindingId),
      'body' => $body,
      'messageId' => $messageId,
      'secret' => $secret,
    ];
  }

  /**
   * Signs and sends a built emission. Fire-and-forget; never throws.
   *
   * @param array{url: string, body: string, messageId: string, secret: string} $emission
   *   The delivery inputs from buildEmission().
   */
  public function send(array $emission): void {
    $timestamp = time();
    $signature = self::sign($emission['secret'], $emission['messageId'], $timestamp, $emission['body']);
    if ($signature === NULL) {
      // A malformed stored secret (not base64) — fixed text, never the value.
      $this->logger->warning('Cinatra publish webhook skipped: the stored webhook secret is not a valid Standard-Webhooks secret.');
      return;
    }

    // HTTP-layer SSRF guard (defense-in-depth over the configured-origin
    // validation): never POST to a loopback/private/link-local target (the
    // documented dev hosts stay permitted). Redirect-following is disabled so
    // a 3xx cannot retarget the request past this check.
    if (!Ssrf::isAllowedUrl($emission['url'])) {
      $this->logger->warning('Cinatra publish webhook blocked: the configured instance is not a public origin.');
      return;
    }

    try {
      $response = $this->httpClient->request('POST', $emission['url'], [
        'timeout' => self::TIMEOUT_SECONDS,
        'http_errors' => FALSE,
        'allow_redirects' => FALSE,
        'headers' => [
          'Content-Type' => 'application/json',
          'Accept' => 'application/json',
          'webhook-id' => $emission['messageId'],
          'webhook-timestamp' => (string) $timestamp,
          'webhook-signature' => $signature,
        ],
        // The exact signed bytes — never re-encoded.
        'body' => $emission['body'],
      ]);
    }
    catch (\Throwable) {
      // Fixed text only — never the secret, signature, body, or transport
      // detail (it can echo the request).
      $this->logger->warning('Cinatra publish webhook transport failed.');
      return;
    }

    $status = $response->getStatusCode();
    if ($status < 200 || $status >= 300) {
      $this->logger->warning('Cinatra publish webhook rejected (HTTP @status).', [
        '@status' => $status,
      ]);
    }
  }

  /**
   * Computes the Standard-Webhooks v1 signature header value.
   *
   * The key is the base64-decoded secret (after the optional whsec_ prefix
   * strip); the signed content is "{id}.{timestamp}.{body}"; the header value
   * is "v1," followed by the base64 of the raw HMAC-SHA256. This matches the
   * standardwebhooks reference libraries byte-for-byte (the cinatra host
   * verifies with exactly that library).
   *
   * @param string $secret
   *   The stored webhook secret (whsec_-prefixed base64).
   * @param string $messageId
   *   The webhook-id header value.
   * @param int $timestamp
   *   Seconds since epoch (the webhook-timestamp header value).
   * @param string $body
   *   The exact request body bytes.
   *
   * @return string|null
   *   The "v1,<base64>" signature, or NULL when the secret does not decode.
   */
  public static function sign(string $secret, string $messageId, int $timestamp, string $body): ?string {
    $encoded = $secret;
    if (str_starts_with($encoded, self::WHSEC_PREFIX)) {
      $encoded = substr($encoded, strlen(self::WHSEC_PREFIX));
    }
    $key = base64_decode($encoded, TRUE);
    if (!is_string($key) || $key === '') {
      return NULL;
    }
    $content = $messageId . '.' . $timestamp . '.' . $body;
    return 'v1,' . base64_encode(hash_hmac('sha256', $content, $key, TRUE));
  }

}

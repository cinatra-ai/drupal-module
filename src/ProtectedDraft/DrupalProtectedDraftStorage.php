<?php

declare(strict_types=1);

namespace Drupal\cinatra\ProtectedDraft;

use Drupal\Component\Datetime\TimeInterface;
use Drupal\Core\Cache\MemoryCache\MemoryCache;
use Drupal\Core\Cache\NullBackend;
use Drupal\Core\Config\ConfigFactoryInterface;
use Drupal\Core\Config\DatabaseStorage;
use Drupal\Core\Config\StorageInterface;
use Drupal\Core\Database\Connection;
use Drupal\Core\Database\Transaction;
use Drupal\Core\Database\Transaction\ClientConnectionTransactionState;
use Drupal\Core\Database\Transaction\TransactionManagerBase;
use Drupal\Core\Entity\EntityTypeManagerInterface;
use Drupal\Core\Entity\ContentEntityInterface;
use Drupal\Core\Entity\ContentEntityStorageBase;
use Drupal\Core\Entity\EntityStorageBase;
use Drupal\Core\Entity\EntityFieldManagerInterface;
use Drupal\Core\Entity\EntityTypeBundleInfoInterface;
use Drupal\Core\Entity\Sql\SqlContentEntityStorage;
use Drupal\Core\Extension\ModuleHandlerInterface;
use Drupal\Core\Image\ImageFactory;
use Drupal\Core\Session\AccountInterface;
use Drupal\node\NodeInterface;

/**
 * Guards actual node revisions and workflow storage in one SQL transaction.
 */
final class DrupalProtectedDraftStorage implements ProtectedDraftStorageInterface {

  /**
   * Node identifier owned by the current root transaction.
   *
   * @var int|null
   */
  private ?int $lockedNode = NULL;
  /**
   * Stored published node used to validate the protected write.
   *
   * @var NodeInterface|null
   */
  private ?NodeInterface $preimage = NULL;
  /**
   * Fresh locked workflow configuration.
   *
   * @var array|null
   */
  private ?array $workflowConfig = NULL;
  /**
   * Complete locked configuration sets used by comparison tokens.
   *
   * @var array
   */
  private array $configuration = [];
  /**
   * Original cache bindings restored after commit or rollback.
   *
   * @var array
   */
  private array $privateCaches = [];
  /**
   * Native root transaction owned by this adapter.
   *
   * @var Transaction|null
   */
  private ?Transaction $ownedTransaction = NULL;
  /**
   * Identifier of the original native root transaction.
   *
   * @var string|null
   */
  private ?string $ownedTransactionId = NULL;
  /**
   * Native transaction manager bound before the owned root starts.
   *
   * @var TransactionManagerBase|null
   */
  private ?TransactionManagerBase $ownedTransactionManager = NULL;
  /**
   * Native client bound before the owned root starts.
   *
   * @var \PDO|null
   */
  private ?\PDO $ownedClient = NULL;

  public function __construct(
    private readonly Connection $database,
    private readonly EntityTypeManagerInterface $entityTypeManager,
    private readonly AccountInterface $account,
    private readonly ConfigFactoryInterface $configFactory,
    private readonly StorageInterface $activeConfig,
    private readonly ModuleHandlerInterface $moduleHandler,
    private readonly EntityFieldManagerInterface $fieldManager,
    private readonly EntityTypeBundleInfoInterface $bundleInfo,
    private readonly TimeInterface $time,
    private readonly ImageFactory $imageFactory,
  ) {
  }

  /**
   * {@inheritdoc}
   */
  public function withLockedNode(int $nid, callable $operation): array {
    if ($this->lockedNode !== NULL || $this->database->inTransaction()
      || $this->database->getClientConnection()->inTransaction()) {
      throw new ProtectedDraftRefusal('A protected edit requires its own root transaction.');
    }
    $this->assertConfigurationStorage();
    $storage = $this->nodeStorage();
    $type = $storage->getEntityType();
    $revision_table = $type->getRevisionTable();
    $base_table = $type->getBaseTable();
    $id = $type->getKey('id');
    $driver = $this->database->driver();
    if (!in_array($driver, ['pgsql', 'mysql', 'sqlite'], TRUE)) {
      throw new ProtectedDraftRefusal('The database cannot provide protected revision locking.');
    }
    $manager = $this->database->transactionManager();
    $expected_manager = 'Drupal\\' . $driver . '\\Driver\\Database\\' . $driver . '\\TransactionManager';
    if (!$manager instanceof TransactionManagerBase || get_class($manager) !== $expected_manager
      || $manager->stackDepth() !== 0) {
      throw new ProtectedDraftRefusal('The core transaction protocol is not available.');
    }
    if ($driver === 'mysql') {
      // READ COMMITTED does not lock a missing revision range against inserts.
      // This affects the next root transaction only, not the session default.
      foreach (array_unique(array_merge(['config'], $storage->getTableMapping()->getTableNames())) as $table) {
        $this->assertInnoDb($table);
      }
      $this->database->query('SET TRANSACTION ISOLATION LEVEL SERIALIZABLE');
    }
    elseif ($driver === 'sqlite') {
      $client = $this->database->getClientConnection();
      $method = new \ReflectionMethod($client, 'beginTransaction');
      if (!in_array($method->getDeclaringClass()->getName(), [
        'Drupal\sqlite\Driver\Database\sqlite\SqliteConnection',
        'Drupal\sqlite\Driver\Database\sqlite\PDOConnection',
      ], TRUE)) {
        throw new ProtectedDraftRefusal('SQLite must reserve its writer lock with the core immediate transaction.');
      }
    }

    $client = $this->database->getClientConnection();
    if (!$client instanceof \PDO) {
      throw new ProtectedDraftRefusal('The native database client cannot provide protected transaction checks.');
    }
    $transaction = $this->database->startTransaction();
    $this->ownedTransaction = $transaction;
    $this->ownedTransactionId = (new \ReflectionProperty(Transaction::class, 'id'))->getValue($transaction);
    $this->ownedTransactionManager = $manager;
    $this->ownedClient = $client;
    try {
      $this->assertActiveTransaction();
      if ($driver === 'pgsql') {
        // Covers ordinary Drupal config/revision writers too, including a NEW
        // workflow assignment or non-default revision with no existing row.
        $this->database->query('LOCK TABLE {config}, {' . $revision_table . '} IN SHARE ROW EXCLUSIVE MODE');
      }
      elseif ($driver === 'mysql') {
        // InnoDB SERIALIZABLE next-key locks protect both existing rows and
        // their gaps. Consume each cursor without retaining a site-wide array.
        $this->consume($this->database->query('SELECT [name] FROM {config} WHERE [collection] = :collection FOR UPDATE', [
          ':collection' => '',
        ]));
      }
      // Storage handlers retain field definitions/table mapping. Rebuild after
      // the configuration lock, and bind the fresh handlers to this connection.
      $this->configFactory->reset();
      $this->fieldManager->clearCachedFieldDefinitions();
      $this->bundleInfo->clearCachedBundles();
      $this->entityTypeManager->clearCachedDefinitions();
      $storage = $this->nodeStorage();
      $fresh_type = $storage->getEntityType();
      if ($fresh_type->getBaseTable() !== $base_table
        || $fresh_type->getRevisionTable() !== $revision_table
        || $fresh_type->getKey('id') !== $id) {
        throw new ProtectedDraftRefusal('The node storage mapping changed; read the page again.');
      }
      $mapped_tables = $storage->getTableMapping()->getTableNames();
      if ($this->moduleHandler->moduleExists('content_moderation')) {
        $moderation_storage = $this->entityTypeManager->getStorage('content_moderation_state');
        $this->assertSqlStorageConnection($moderation_storage);
        $mapped_tables = array_merge($mapped_tables, $moderation_storage->getTableMapping()->getTableNames());
      }
      // Core's normal loaders can publish uncommitted entities into shared
      // persistent caches. Keep BOTH handlers' caches local until commit or
      // rollback, including the loads performed by core moderation save hooks.
      $this->isolateCaches($storage);
      if (isset($moderation_storage)) {
        $this->isolateCaches($moderation_storage);
      }
      if ($driver === 'mysql') {
        foreach (array_unique($mapped_tables) as $table) {
          $this->assertInnoDb($table);
        }
        $this->consume($this->database->query('SELECT [' . $id . '] FROM {' . $revision_table . '} WHERE [' . $id . '] = :nid FOR UPDATE', [
          ':nid' => $nid,
        ]));
      }
      // SQLite's root BEGIN IMMEDIATE has already reserved the writer. The
      // other drivers also protect in-place/default saves through the node row.
      $query = $this->database->select($base_table, 'n')->fields('n', [$id])->condition($id, $nid);
      if ($driver !== 'sqlite') {
        $query->forUpdate();
      }
      if (!$query->execute()->fetchField()) {
        throw new ProtectedDraftRefusal('The page is not available for a protected edit.');
      }
      $this->lockedNode = $nid;
      $result = $operation();
      $this->assertActiveTransaction();
      if (method_exists($transaction, 'commitOrRelease')) {
        $transaction->commitOrRelease();
      }
      else {
        // The byte-grounded Drupal 10.3 protocol has no commitOrRelease().
        // Unpile explicitly while exceptions are catchable, not on destruction.
        $transaction_id = (new \ReflectionProperty(Transaction::class, 'id'))->getValue($transaction);
        $manager->unpile($transaction->name(), $transaction_id);
      }
      if ($this->transactionState() !== ClientConnectionTransactionState::Committed
        || $manager->stackDepth() !== 0
        || $this->database->inTransaction()
        || $this->database->transactionManager() !== $this->ownedTransactionManager
        || $this->database->getClientConnection() !== $this->ownedClient
        || $this->clientTransactionActive(TRUE)) {
        throw new ProtectedDraftRefusal('The protected transaction did not finish its root commit.');
      }
      return $result;
    }
    catch (\Throwable $e) {
      // startTransaction() succeeded before entering this try block, so every
      // failure here has an owned transaction to roll back.
      try {
        $transaction->rollBack();
      }
      catch (\Throwable $rollback_error) {
        throw new ProtectedDraftRefusal('The edit could not be verified; inspect the page revision before retrying.', 0, $rollback_error);
      }
      throw $e;
    }
    finally {
      try {
        $this->restoreCaches();
      }
      finally {
        $this->lockedNode = NULL;
        $this->preimage = NULL;
        $this->workflowConfig = NULL;
        $this->configuration = [];
        $this->ownedTransaction = NULL;
        $this->ownedTransactionId = NULL;
        $this->ownedTransactionManager = NULL;
        $this->ownedClient = NULL;
      }
    }
  }

  /**
   * {@inheritdoc}
   */
  public function readDefault(int $nid, string $language, array $fields): array {
    $this->assertLocked($nid);
    $storage = $this->nodeStorage();
    $node = $this->hydrateDefault($storage, $nid);
    if (!$node instanceof NodeInterface || !$node->hasTranslation($language)) {
      throw new ProtectedDraftRefusal('The exact page translation is not available.');
    }
    $workflow = $this->workflowFor($node);
    $this->assertFreshFieldConfiguration($node);
    $this->bindStoredModeration($node, $workflow);
    $raw_translation = $node->getTranslation($language);
    foreach ($fields as $field) {
      if (!$raw_translation->hasField($field)) {
        throw new ProtectedDraftRefusal('A requested field does not exist on this page.');
      }
    }
    $stored_fields = $this->values($raw_translation, $fields);
    $published = [];
    $published_languages = [];
    foreach ($node->getTranslationLanguages() as $langcode => $lang) {
      // INTERNAL SQL-hydrated equality snapshot, never a load-hook echo.
      $published[$langcode] = $node->getTranslation($langcode)->toArray();
      if ($node->getTranslation($langcode)->isPublished()) {
        $published_languages[] = (string) $langcode;
      }
    }
    $this->entityTypeManager->getAccessControlHandler('node')->resetCache();
    // Access hooks inspect a clone; they cannot mutate stored return values.
    $translation = $this->readableTranslation(clone $node, $language, $fields);
    $translation_languages = $this->viewableTranslationLanguages(clone $node);
    $definitions = $raw_translation->getFieldDefinitions();
    $moderation = $definitions['moderation_state'] ?? NULL;
    $canonical = $moderation !== NULL
      && $moderation->getFieldStorageDefinition()->getProvider() === 'content_moderation'
      && !isset($definitions['field_moderation_state']);
    $states = [];
    $allowed = [];
    if ($workflow !== NULL) {
      $plugin = $workflow->getTypePlugin();
      foreach ($plugin->getStates() as $state) {
        $states[$state->id()] = [
          'published' => $state->isPublishedState(),
          'default_revision' => $state->isDefaultRevisionState(),
        ];
      }
      $current = $raw_translation->get('moderation_state')->value;
      if (is_string($current) && $current !== '' && $plugin->hasState($current)) {
        foreach ($plugin->getState($current)->getTransitions() as $transition) {
          if ($this->account->hasPermission('use ' . $workflow->id() . ' transition ' . $transition->id())) {
            $allowed[] = $transition->to()->id();
          }
        }
      }
    }
    $access = [];
    foreach ($fields as $field) {
      $definition = $definitions[$field];
      $access[$field] = $this->editableField($translation, $field)
        && $translation->get($field)->access('edit', $this->account, TRUE)->isAllowed()
        && $definition->getFieldStorageDefinition()->isRevisionable();
    }
    // Names only, so the connector can explicitly request the complete
    // readable review field set without guessing a bundle's field schema.
    $available_fields = [];
    foreach (array_keys($definitions) as $field) {
      if ($this->editableField($translation, $field)
        && $translation->get($field)->access('view', $this->account, TRUE)->isAllowed()) {
        $available_fields[] = $field;
      }
    }
    $this->preimage = $raw_translation;
    $preimage = [
      'node_id' => (int) $node->id(),
      'uuid' => $node->uuid(),
      'language' => $raw_translation->language()->getId(),
      'default_revision_id' => (int) $node->getRevisionId(),
      // Whole-node latest, not a per-language projection hiding another draft.
      'latest_revision_id' => $this->latestRevisionId($storage, $nid),
      'is_default_revision' => $node->isDefaultRevision(),
      'is_published' => $raw_translation->isPublished(),
      // The stored changed time of this translation, for the unpublished
      // write binding. The content fingerprint covers it as well.
      'changed' => (int) $raw_translation->getChangedTime(),
      // INTERNAL: the published translations of the default revision. An
      // unpublished write refuses a page with any published translation.
      'published_languages' => $published_languages,
      'moderated' => $workflow !== NULL,
      // INTERNAL: the stored workflow state of this translation, or NULL.
      'moderation_state' => $workflow !== NULL ? $raw_translation->get('moderation_state')->value : NULL,
      'canonical_moderation_field' => $canonical,
      'workflow_fingerprint' => $this->workflowFingerprint($definitions),
      // The binding names its translation: the same content read for another
      // language gives another fingerprint, so it cannot write that language.
      'preimage_fingerprint' => $this->fingerprint([
        'language' => $raw_translation->language()->getId(),
        'values' => $published,
      ]),
      'can_read' => TRUE,
      'can_update' => $translation->access('update', $this->account, TRUE)->isAllowed(),
      // The core check behind the editor's Published checkbox.
      'can_publish' => $translation->get('status')->access('edit', $this->account, TRUE)->isAllowed(),
      // A moderated save sets moderation_state; its edit access is checked
      // with the transition permission.
      'can_edit_moderation_state' => $workflow !== NULL && $translation->get('moderation_state')->access('edit', $this->account, TRUE)->isAllowed(),
      'draft_states' => $states,
      'allowed_draft_states' => array_values(array_unique($allowed)),
      'field_access' => $access,
      'available_fields' => $available_fields,
      // Every translation of the default revision, so a caller can bind a
      // candidate language (for example a computed path item) before a write;
      // removed below when the account may not view one of them.
      'translation_languages' => $translation_languages,
      'fields' => $stored_fields,
      'published_values' => $published,
    ];
    if ($translation_languages === NULL) {
      // A translation this account may not view: report no list at all.
      unset($preimage['translation_languages']);
    }
    return $preimage;
  }

  /**
   * {@inheritdoc}
   */
  public function originalLanguage(int $nid): ?string {
    $this->assertLocked($nid);
    $node = $this->hydrateDefault($this->nodeStorage(), $nid);
    if (!$node instanceof NodeInterface) {
      return NULL;
    }
    $language = $node->getUntranslated()->language()->getId();
    return is_string($language) && $language !== '' ? $language : NULL;
  }

  /**
   * {@inheritdoc}
   */
  public function saveDraft(int $nid, string $language, string $state, array $updates): int {
    $this->assertLocked($nid);
    if (!$this->preimage || (int) $this->preimage->id() !== $nid
      || $this->preimage->language()->getId() !== $language) {
      throw new ProtectedDraftRefusal('The edit is not bound to its authorized preimage.');
    }
    $before_content = $this->draftContent($this->preimage, TRUE);
    $shared_fields = [];
    $requested_items = [];
    $candidate_items = [];
    $node = clone $this->preimage;
    foreach ($updates as $field => $items) {
      if (!$this->editableField($node, $field) || !is_array($items) || !array_is_list($items)) {
        throw new ProtectedDraftRefusal('Updates must use editable revisioned fields and structured item values.');
      }
      if (!$node->getFieldDefinition($field)->isTranslatable()) {
        $shared_fields[] = $field;
      }
      $this->assertItemShapes($node, $field, $items);
      $node->get($field)->setValue($items);
      // What was reviewed is the request itself, as sent: its items that the
      // field does not treat as empty, with their supplied property values
      // untouched by any setter, rounding or save normalisation.
      $requested = $this->requestedItems($node, $field, $items);
      // The candidate holds the field's own normalised items from here on: an
      // item the field treats as empty is gone, so no check below (text format,
      // validation, field access) examines it, and the save sees the same
      // items as the reviewed value does.
      $node->get($field)->filterEmptyItems();
      $this->assertNumbersExact($node, $field, $requested);
      $requested_items[$field] = $requested;
      // What this write puts into each item before any field save logic: the
      // supplied properties, and the field type's empty value for the rest.
      $candidate_items[$field] = $node->get($field)->getValue();
    }
    $node->setNewRevision(TRUE);
    $node->isDefaultRevision(FALSE);
    $node->setUnpublished();
    $node->set('moderation_state', $state);
    // The edited translation is affected by this revision, also when no value
    // differs; enforced, so core keeps it, and verified after the save.
    $node->setRevisionTranslationAffected(TRUE);
    $node->setRevisionTranslationAffectedEnforced(TRUE);
    $node->setRevisionUserId((int) $this->account->id());
    $node->setRevisionCreationTime(time());
    $node->setRevisionLogMessage('Protected draft awaiting review.');
    $this->assertDraftAccess($node, array_keys($updates));
    // Only after the reference validation and access checks above, so no
    // file the caller may not reference is opened.
    foreach ($updates as $field => $items) {
      $this->assertImageDimensions($node, $field, $items);
    }
    // Core moderation's workflow must still be exactly the raw locked one.
    $fingerprint = $this->workflowFingerprint($node->getFieldDefinitions());
    $this->workflowFor($node);
    $this->assertFreshFieldConfiguration($node);
    if (!hash_equals($fingerprint, $this->workflowFingerprint($node->getFieldDefinitions()))) {
      throw new ProtectedDraftRefusal('The workflow or field configuration changed before saving.');
    }
    // Every translation's stored moderation state before the save.
    $before_states = $this->storedModerationStates($this->preimage, $this->workflowFor($this->preimage));
    $storage = $this->nodeStorage();
    $this->assertActiveTransaction();
    $storage->save($node);
    $this->assertActiveTransaction();
    $stored = $this->hydrateRevision($storage, (int) $node->getRevisionId());
    if (!$stored instanceof NodeInterface || (int) $stored->id() !== $nid
      || $stored->uuid() !== $this->preimage->uuid() || !$stored->hasTranslation($language)) {
      throw new ProtectedDraftRefusal('The stored draft identity could not be verified.');
    }
    $workflow = $this->workflowFor($stored);
    $this->assertFreshFieldConfiguration($stored);
    $this->bindStoredModeration($stored, $workflow);
    $this->assertOtherModerationStatesKept($before_states, $this->storedModerationStates($stored, $workflow), $language);
    // Save hooks can rewrite values after the proposed candidate passed access.
    // Validate actual SQL content/permissions before the root may commit.
    ProtectedDraftFieldScope::assertMatches($before_content, $this->draftContent($stored), $language, array_keys($updates), $shared_fields, (int) $this->time->getRequestTime(), $this->sharedChangeLanguages($this->preimage));
    $this->assertDraftAccess(clone $stored->getTranslation($language), array_keys($updates));
    // The one stored-as-reviewed comparison (see saveUnpublished()): the
    // scope check skips the requested fields, so a save hook must not have
    // replaced a reviewed value with another valid one.
    $stored_values = $this->values($stored->getTranslation($language), array_keys($updates));
    ProtectedDraftFieldScope::assertStoredAsReviewed($this->reviewedItems($stored->getTranslation($language), $requested_items, $candidate_items), $stored_values, $this->propertyTypes($stored->getTranslation($language), array_keys($updates)));
    return (int) $node->getRevisionId();
  }

  /**
   * {@inheritdoc}
   */
  public function saveUnpublished(int $nid, string $language, array $updates, bool $publish, ?string $state): int {
    return $this->saveDefaultRevision($nid, $language, $updates, $publish, $state, FALSE);
  }

  /**
   * {@inheritdoc}
   */
  public function savePublished(int $nid, string $language, array $updates, ?string $state): int {
    return $this->saveDefaultRevision($nid, $language, $updates, FALSE, $state, TRUE);
  }

  /**
   * Saves one default revision and verifies what was stored.
   *
   * With $live TRUE the edited translation is published and stays published;
   * otherwise the page has no published translation, and $publish publishes
   * this one in the same save.
   */
  private function saveDefaultRevision(int $nid, string $language, array $updates, bool $publish, ?string $state, bool $live): int {
    $this->assertLocked($nid);
    if (!$this->preimage || (int) $this->preimage->id() !== $nid
      || $this->preimage->language()->getId() !== $language) {
      throw new ProtectedDraftRefusal('The edit is not bound to its authorized preimage.');
    }
    if (!$updates && !$publish) {
      throw new ProtectedDraftRefusal($live ? 'A write to a published page needs field values.' : 'An unpublished write needs field values or the publish step.');
    }
    // The service chose $state from the same locked read; the raw locked
    // configuration must still agree on whether the page is moderated, and
    // the state must exist in its workflow.
    $workflow = $this->workflowFor($this->preimage);
    if (($workflow === NULL) !== ($state === NULL)
      || ($workflow !== NULL && !$workflow->getTypePlugin()->hasState($state))) {
      throw new ProtectedDraftRefusal('The page workflow changed; read it again before editing.');
    }
    if ($live && !$this->preimage->isPublished()) {
      throw new ProtectedDraftRefusal('This page is not published in this language.');
    }
    if (!$live) {
      foreach ($this->preimage->getTranslationLanguages() as $langcode => $unused) {
        if ($this->preimage->getTranslation($langcode)->isPublished()) {
          throw new ProtectedDraftRefusal('This page is published; edit it through the protected draft instead.');
        }
      }
    }
    $before_content = $this->draftContent($this->preimage, TRUE);
    $shared_fields = [];
    $requested_items = [];
    $candidate_items = [];
    $node = clone $this->preimage;
    foreach ($updates as $field => $items) {
      if (!is_string($field) || !$this->editableField($node, $field) || !is_array($items) || !array_is_list($items)) {
        throw new ProtectedDraftRefusal('Updates must use editable revisioned fields and structured item values.');
      }
      if (!$node->getFieldDefinition($field)->isTranslatable()) {
        // One stored value serves every language: this save would make it
        // public in languages the person did not review.
        if ($live && count($this->preimage->getTranslationLanguages()) > 1) {
          throw new ProtectedDraftRefusal('A requested field has one value for all languages of this published page; it cannot be changed here.');
        }
        $shared_fields[] = $field;
      }
      $this->assertItemShapes($node, $field, $items);
      $node->get($field)->setValue($items);
      // What was reviewed is the request itself, as sent: its items that the
      // field does not treat as empty, with their supplied property values
      // untouched by any setter, rounding or save normalisation.
      $requested = $this->requestedItems($node, $field, $items);
      // The candidate holds the field's own normalised items from here on: an
      // item the field treats as empty is gone, so no check below (text format,
      // validation, field access) examines it, and the save sees the same
      // items as the reviewed value does.
      $node->get($field)->filterEmptyItems();
      $this->assertNumbersExact($node, $field, $requested);
      $requested_items[$field] = $requested;
      // What this write puts into each item before any field save logic: the
      // supplied properties, and the field type's empty value for the rest.
      $candidate_items[$field] = $node->get($field)->getValue();
    }
    $node->setNewRevision(TRUE);
    $node->isDefaultRevision(TRUE);
    if ($publish) {
      $node->setPublished();
    }
    if ($state !== NULL) {
      // Core moderation sets status and the default flag from this state; the
      // service verifies the stored result.
      $node->set('moderation_state', $state);
    }
    // The edited translation is affected by this revision, also when no value
    // differs; enforced, so core keeps it, and verified after the save.
    $node->setRevisionTranslationAffected(TRUE);
    $node->setRevisionTranslationAffectedEnforced(TRUE);
    $node->setRevisionUserId((int) $this->account->id());
    $node->setRevisionCreationTime(time());
    $node->setRevisionLogMessage($publish ? 'Reviewed change published.' : 'Reviewed change saved.');
    $this->assertDefaultWriteAccess($node, array_keys($updates), $publish, $state !== NULL);
    // Only after the reference validation and access checks above, so no
    // file the caller may not reference is opened.
    foreach ($updates as $field => $items) {
      $this->assertImageDimensions($node, $field, $items);
    }
    $fingerprint = $this->workflowFingerprint($node->getFieldDefinitions());
    $this->workflowFor($node);
    $this->assertFreshFieldConfiguration($node);
    if (!hash_equals($fingerprint, $this->workflowFingerprint($node->getFieldDefinitions()))) {
      throw new ProtectedDraftRefusal('The workflow or field configuration changed before saving.');
    }
    // Every translation's stored moderation state before the save.
    $before_states = $this->storedModerationStates($this->preimage, $this->workflowFor($this->preimage));
    $storage = $this->nodeStorage();
    $this->assertActiveTransaction();
    $storage->save($node);
    $this->assertActiveTransaction();
    $stored = $this->hydrateRevision($storage, (int) $node->getRevisionId());
    if (!$stored instanceof NodeInterface || (int) $stored->id() !== $nid
      || $stored->uuid() !== $this->preimage->uuid() || !$stored->hasTranslation($language)) {
      throw new ProtectedDraftRefusal('The stored revision identity could not be verified.');
    }
    $stored_workflow = $this->workflowFor($stored);
    if (($stored_workflow === NULL) !== ($state === NULL)) {
      throw new ProtectedDraftRefusal('The page workflow changed during the save; the write was rolled back.');
    }
    $this->assertFreshFieldConfiguration($stored);
    $this->bindStoredModeration($stored, $stored_workflow);
    $this->assertOtherModerationStatesKept($before_states, $this->storedModerationStates($stored, $stored_workflow), $language);
    // Save hooks can rewrite values after the candidate passed access. The
    // scope check excludes only the requested fields and this translation's
    // status; the service checks that status against the publish step.
    ProtectedDraftFieldScope::assertMatches($before_content, $this->draftContent($stored), $language, array_keys($updates), $shared_fields, (int) $this->time->getRequestTime(), $this->sharedChangeLanguages($this->preimage));
    $this->assertDefaultWriteAccess(clone $stored->getTranslation($language), array_keys($updates), $publish, $state !== NULL);
    // The one stored-as-reviewed comparison, the same as in saveDraft(). The
    // scope check above covers every field NOT requested, revisionable or not;
    // this one covers the requested fields: what is stored, and with publish
    // what goes live, must hold every supplied property as sent and every
    // other property as this write left it (see reviewedItems()). The stored
    // value is read from the saved row, so a save hook that replaced,
    // refilled or added a value differs.
    $stored_values = $this->values($stored->getTranslation($language), array_keys($updates));
    ProtectedDraftFieldScope::assertStoredAsReviewed($this->reviewedItems($stored->getTranslation($language), $requested_items, $candidate_items), $stored_values, $this->propertyTypes($stored->getTranslation($language), array_keys($updates)));
    // The site shows the default row, which SQL stores apart from the revision
    // checked above. Every field of every translation must be the same there.
    $public = $this->hydrateDefault($storage, $nid);
    if (!$public instanceof NodeInterface || $public->getRevisionId() !== $stored->getRevisionId()
      || $this->comparableContent($public) !== $this->comparableContent($stored)) {
      throw new ProtectedDraftRefusal('The page does not hold the values that were checked; the write was rolled back.');
    }
    return (int) $node->getRevisionId();
  }

  /**
   * The stored content in one order, to compare two reads of it.
   */
  private function comparableContent(NodeInterface $node): array {
    $content = $this->draftContent($node);
    ksort($content);
    foreach ($content as &$fields) {
      ksort($fields);
    }
    return $content;
  }

  /**
   * Checks the edit, publish, field and text-format access of the write.
   *
   * These are the checks of an editor's own save: update access on the page,
   * edit access on every field the save changes: each written field, the
   * status field to publish an unmoderated page, and the moderation_state
   * field of a moderated page, whose state the save sets in addition to the
   * workflow transition permission the service checked.
   */
  private function assertDefaultWriteAccess(NodeInterface $node, array $fields, bool $publish, bool $moderated): void {
    foreach ($fields as $field) {
      $this->assertTextFormatAccess($node, $field);
    }
    $this->entityTypeManager->getAccessControlHandler('node')->resetCache();
    if (!$node->access('view', $this->account, TRUE)->isAllowed()
      || !$node->access('update', $this->account, TRUE)->isAllowed()) {
      throw new ProtectedDraftRefusal('Editing this page is not permitted.');
    }
    if ($publish && !$moderated && !$node->get('status')->access('edit', $this->account, TRUE)->isAllowed()) {
      throw new ProtectedDraftRefusal('Publishing this page is not permitted.');
    }
    if ($moderated && !$node->get('moderation_state')->access('edit', $this->account, TRUE)->isAllowed()) {
      throw new ProtectedDraftRefusal('Changing the workflow state of this page is not permitted.');
    }
    foreach ($fields as $field) {
      if (!$node->get($field)->access('view', $this->account, TRUE)->isAllowed()
        || !$node->get($field)->access('edit', $this->account, TRUE)->isAllowed()) {
        throw new ProtectedDraftRefusal('A requested field cannot be edited in this translation.');
      }
    }
    if (count($node->validate())) {
      throw new ProtectedDraftRefusal('The field values are invalid; nothing was written.');
    }
  }

  /**
   * Checks stored draft edit, field and text-format access before commit.
   */
  private function assertDraftAccess(NodeInterface $node, array $fields): void {
    // Check actual text-format USE before entity access hooks inspect the
    // candidate. A later hook cannot substitute a safer format for this check.
    foreach ($fields as $field) {
      $this->assertTextFormatAccess($node, $field);
    }
    $access_handler = $this->entityTypeManager->getAccessControlHandler('node');
    $access_handler->resetCache();
    if (!$node->access('view revision', $this->account, TRUE)->isAllowed()
      || !$node->access('view', $this->account, TRUE)->isAllowed()
      || !$node->access('update', $this->account, TRUE)->isAllowed()) {
      throw new ProtectedDraftRefusal('The proposed draft is not readable; the live page was not edited.');
    }
    // The draft save also sets moderation_state; its edit access must allow
    // it, in addition to the transition permission.
    if (!$node->get('moderation_state')->access('edit', $this->account, TRUE)->isAllowed()) {
      throw new ProtectedDraftRefusal('Changing the workflow state of this page is not permitted.');
    }
    foreach ($fields as $field) {
      if (!$node->get($field)->access('view', $this->account, TRUE)->isAllowed()
        || !$node->get($field)->access('edit', $this->account, TRUE)->isAllowed()) {
        throw new ProtectedDraftRefusal('A proposed draft field is not readable or editable.');
      }
    }
    if (count($node->validate())) {
      throw new ProtectedDraftRefusal('The draft field values are invalid; the live page was not edited.');
    }
  }

  /**
   * Reads a field's non-empty items, on a detached copy.
   *
   * Used for checks that read what the field holds (the text format of each
   * item): empty items are dropped. No field save logic runs.
   */
  private function normalisedItems(NodeInterface $node, string $field): array {
    // No preSave(): this runs during the checks, before every refusal, and a
    // field's save logic can have side effects. The text field types this is
    // used for (see assertTextFormatAccess()) derive nothing in preSave().
    $list = clone $node->get($field);
    $list->filterEmptyItems();
    return $list->getValue();
  }

  /**
   * Returns the requested items that the field does not treat as empty.
   *
   * Called right after setValue(), before the empty items are dropped. The
   * values are the request's own, never read back from the field.
   *
   * @param \Drupal\node\NodeInterface $node
   *   The candidate, whose field was just set to $items.
   * @param string $field
   *   The field name.
   * @param array $items
   *   The requested items, a list.
   */
  private function requestedItems(NodeInterface $node, string $field, array $items): array {
    $requested = [];
    foreach ($items as $delta => $item) {
      if (!$node->get($field)->get($delta)->isEmpty()) {
        $requested[] = $item;
      }
    }
    return $requested;
  }

  /**
   * Refuses a requested number that its field cannot store exactly.
   *
   * Checked before the save, from the request's own values and the field
   * type's settings, so the reason is clear and nothing is written. The same
   * difference would also roll the write back after the save, because the
   * stored value is compared with the requested one.
   */
  private function assertNumbersExact(NodeInterface $node, string $field, array $requested): void {
    $storage = $node->getFieldDefinition($field)->getFieldStorageDefinition();
    $settings = $storage->getSettings();
    $types = [];
    foreach ($storage->getPropertyDefinitions() as $name => $property) {
      $types[$name] = $property->getDataType();
    }
    $columns = $storage->getSchema()['columns'] ?? [];
    ProtectedDraftFieldScope::assertNumbersExact($requested, $types, $settings, is_array($columns) ? $columns : []);
  }

  /**
   * Builds the value each requested field must hold after the save.
   *
   * Each requested item replaces the stored item at its position, so after
   * the save every stored property must be:
   * - a property the caller supplied: exactly as sent, so a field or save
   *   hook that rounds, coerces, replaces or truncates it leaves a difference
   *   (a number the field cannot hold exactly is refused even before the
   *   save, see assertNumbersExact());
   * - a property the caller did not supply: what this write put into the
   *   item before the save, the field type's empty value; a save hook that
   *   fills it in (a summary, a link title) leaves a difference;
   * - except a property the field TYPE derives from the supplied ones, listed
   *   in derivedProperties(): it must equal what the type derives, computed
   *   here from its source (for an image, the file's real dimensions), never
   *   by running field save logic.
   * The item count must match too. No field save logic runs outside the real
   * save, so it runs exactly once per write.
   *
   * @param \Drupal\node\NodeInterface $stored
   *   The saved translation, for the field definitions.
   * @param array $requested
   *   Per field, the request's own non-empty items, from requestedItems().
   * @param array $candidate
   *   Per field, the items this write handed to the save, read before it.
   */
  private function reviewedItems(NodeInterface $stored, array $requested, array $candidate): array {
    $reviewed = [];
    foreach ($requested as $field => $items) {
      $names = $this->storedPropertyNames($stored, $field);
      $reviewed[$field] = [];
      foreach ($items as $delta => $item) {
        $before = is_array($candidate[$field][$delta] ?? NULL) ? $candidate[$field][$delta] : [];
        $expected = [];
        foreach ($names as $name) {
          $expected[$name] = array_key_exists($name, $item) ? $item[$name] : ($before[$name] ?? NULL);
        }
        $reviewed[$field][] = $this->derivedProperties($stored, $field, $item) + $expected;
      }
    }
    return $reviewed;
  }

  /**
   * Returns what a core field type derives for an item, by a fixed list.
   *
   * Of the field types a write accepts, only the image type fills stored
   * properties from the supplied ones (ImageItem::preSave()): when the item
   * holds no width or no height, both become the referenced image file's real
   * dimensions, or stay empty when the file is no valid image. Supplied
   * dimensions must already be the file's own (assertImageDimensions()), so
   * an image item's width and height are always expected to be the file's
   * real dimensions. Every other
   * core type derives nothing a write can store: a text item's processed
   * value is computed, not stored; file, link, string, number and reference
   * items keep what they are given (a decimal is refused before the save if
   * it would round). A contrib type that derives a value is not listed, so
   * the derived value differs and the write is refused.
   *
   * @return array
   *   The derived property values to expect, keyed by property name.
   */
  private function derivedProperties(NodeInterface $stored, string $field, array $item): array {
    return $stored->getFieldDefinition($field)->getType() === 'image'
      ? $this->imageDimensions($item['target_id'] ?? NULL)
      : [];
  }

  /**
   * Refuses supplied image dimensions that are not the file's own.
   *
   * Runs before the save, after the reference validation and the access
   * checks, so only a file the caller may reference is opened. Each
   * dimension the caller supplied must equal the referenced file's real one,
   * so a new file with stale or made-up dimensions is not stored; an omitted
   * dimension is derived by the field as before.
   */
  private function assertImageDimensions(NodeInterface $node, string $field, array $items): void {
    if ($node->getFieldDefinition($field)->getType() !== 'image') {
      return;
    }
    foreach ($items as $item) {
      if (!is_array($item) || (!isset($item['width']) && !isset($item['height']))) {
        continue;
      }
      $real = $this->imageDimensions($item['target_id'] ?? NULL);
      foreach (['width', 'height'] as $name) {
        if (isset($item[$name]) && (string) $item[$name] !== (string) ($real[$name] ?? '')) {
          throw new ProtectedDraftRefusal("An image's width and height must be the file's own dimensions; nothing was written.");
        }
      }
    }
  }

  /**
   * Reads the real dimensions of a referenced image file.
   *
   * @return array
   *   The width and height, both NULL when the file is missing or no valid
   *   image.
   */
  private function imageDimensions(mixed $target): array {
    $file_storage = $this->entityTypeManager->getStorage('file');
    $file = $file_storage instanceof SqlContentEntityStorage && is_numeric($target)
      ? $this->hydrateDefault($file_storage, (int) $target)
      : NULL;
    $uri = $file ? $file->get('uri')->value : NULL;
    if (!is_string($uri)) {
      return ['width' => NULL, 'height' => NULL];
    }
    $image = $this->imageFactory->get($uri);
    return $image->isValid()
      ? ['width' => $image->getWidth(), 'height' => $image->getHeight()]
      : ['width' => NULL, 'height' => NULL];
  }

  /**
   * Lists the stored (not computed) property names of a field.
   */
  private function storedPropertyNames(NodeInterface $node, string $field): array {
    $names = [];
    foreach ($node->getFieldDefinition($field)->getFieldStorageDefinition()->getPropertyDefinitions() as $name => $property) {
      if (!$property->isComputed()) {
        $names[] = $name;
      }
    }
    return $names;
  }

  /**
   * Refuses a requested item that is not a map of the field's properties.
   *
   * Runs before anything else reads the items, so no shape error can occur
   * after the save. Each item must be a map whose keys are stored property
   * names of the field and whose values are scalars or NULL (an array only
   * for a property of the map type, such as a link's options). A bare value
   * as an item (shorthand for the main property) is refused rather than
   * normalised, because not every field type has one main property.
   */
  private function assertItemShapes(NodeInterface $node, string $field, array $items): void {
    $types = [];
    foreach ($node->getFieldDefinition($field)->getFieldStorageDefinition()->getPropertyDefinitions() as $name => $property) {
      if (!$property->isComputed()) {
        $types[$name] = $property->getDataType();
      }
    }
    foreach ($items as $item) {
      if (!is_array($item) || ($item !== [] && array_is_list($item))) {
        throw new ProtectedDraftRefusal('Each field item must be a map of the field\'s property names; nothing was written.');
      }
      foreach ($item as $name => $value) {
        if (!is_string($name) || !isset($types[$name])) {
          throw new ProtectedDraftRefusal('A field item names a property the field does not store; nothing was written.');
        }
        if (!is_scalar($value) && $value !== NULL && !(is_array($value) && $types[$name] === 'map')) {
          throw new ProtectedDraftRefusal('A field item property must be a single value; nothing was written.');
        }
      }
    }
  }

  /**
   * Internal only: includes unreadable fields without exporting their values.
   *
   * Every stored field of every translation counts, revisionable or not, so a
   * save hook changing a field nobody asked to write is seen. Left out:
   * - computed fields, which are never stored;
   * - the metadata of the REVISION, one value for all translations and set by
   *   every save: vid, revision_uid, revision_timestamp, revision_log,
   *   revision_default;
   * - the metadata of one TRANSLATION, which the save changes only for the
   *   translation it edits: changed, and revision_translation_affected. The
   *   scope check removes both for the edited translation alone. For every
   *   other translation "changed" is compared as it was, and the affected
   *   flag is compared as a boolean: core sets it only for a translation with
   *   changes, so an untouched one holds no flag after the save, whatever the
   *   previous revision held ($as_new_revision says so for the before side).
   *
   * @param \Drupal\node\NodeInterface $node
   *   The node whose translations are read.
   * @param bool $as_new_revision
   *   TRUE for the before side: the flag an untouched translation holds in the
   *   revision about to be saved.
   */
  private function draftContent(NodeInterface $node, bool $as_new_revision = FALSE): array {
    $per_revision = [
      'vid',
      'revision_uid',
      'revision_timestamp',
      'revision_log',
      'revision_default',
    ];
    $content = [];
    foreach ($node->getTranslationLanguages() as $language => $unused) {
      $translation = $node->getTranslation($language);
      foreach ($translation->getFieldDefinitions() as $name => $definition) {
        if ($definition->isComputed() || in_array($name, $per_revision, TRUE)) {
          continue;
        }
        $value = $translation->get($name)->getValue();
        if ($name === 'revision_translation_affected') {
          $value = !$as_new_revision && !empty($value[0]['value']);
        }
        $content[$language][$name] = $value;
      }
    }
    return $content;
  }

  /**
   * Lists the translations for which core counts an untranslatable field.
   *
   * ContentEntityBase::hasTranslationChanges() skips untranslatable fields for
   * a non-default translation when the bundle's untranslatable fields affect
   * only the default translation; for every other translation a changed
   * untranslatable field is a change of that translation.
   */
  private function sharedChangeLanguages(NodeInterface $node): array {
    $languages = [];
    foreach (array_keys($node->getTranslationLanguages()) as $language) {
      $translation = $node->getTranslation($language);
      if ($translation->isDefaultTranslation() || !$translation->isDefaultTranslationAffectedOnly()) {
        $languages[] = $language;
      }
    }
    return $languages;
  }

  /**
   * {@inheritdoc}
   */
  public function readRevision(int $nid, int $revision, string $language, array $fields): array {
    $this->assertLocked($nid);
    $storage = $this->nodeStorage();
    // Hydrate actual SQL field items without public cache/load-hook stages.
    $default = $this->hydrateDefault($storage, $nid);
    if (!$default instanceof NodeInterface) {
      throw new ProtectedDraftRefusal('The page is not available.');
    }
    $stored = $this->hydrateRevision($storage, $revision);
    if (!$stored instanceof NodeInterface || (int) $stored->id() !== $nid) {
      throw new ProtectedDraftRefusal('The exact page revision is not available.');
    }
    $default_id = (int) $default->getRevisionId();
    $workflow = $this->workflowFor($stored);
    $this->assertFreshFieldConfiguration($stored);
    $this->bindStoredModeration($stored, $workflow);
    if (!$stored->hasTranslation($language)) {
      throw new ProtectedDraftRefusal('The exact page translation is not available.');
    }
    $translation = $stored->getTranslation($language);
    $result = [
      'node_id' => (int) $stored->id(),
      'uuid' => $stored->uuid(),
      'language' => $translation->language()->getId(),
      'revision_id' => (int) $stored->getRevisionId(),
      'default_revision_id' => $default_id,
      'is_default_revision' => $revision === $default_id,
      'is_published' => $translation->isPublished(),
      'moderation_state' => $translation->hasField('moderation_state') ? $translation->get('moderation_state')->value : NULL,
      'fields' => $this->values($translation, $fields),
    ];
    $this->entityTypeManager->getAccessControlHandler('node')->resetCache();
    $access_node = clone $stored->getTranslation($language);
    if (!$access_node->access('view revision', $this->account, TRUE)->isAllowed()) {
      throw new ProtectedDraftRefusal('Reading this stored revision is not permitted.');
    }
    $this->readableTranslation($access_node, $language, $fields);
    return $result;
  }

  /**
   * Verifies the locked configuration storage.
   *
   * Verifies active configuration and global access handlers use the locked
   * storage.
   */
  private function assertConfigurationStorage(): void {
    // Backend-overridable active storage cannot be assumed to use these rows.
    // Verify the actual native storage connection/table/collection, not just a
    // matching initial value from a different backend or cached wrapper.
    if (get_class($this->activeConfig) !== DatabaseStorage::class) {
      throw new ProtectedDraftRefusal('The workflow storage does not support protected transaction locking.');
    }
    self::assertSiteHandlers($this->configFactory, $this->entityTypeManager);
    foreach (['connection' => $this->database, 'table' => 'config', 'collection' => ''] as $property => $expected) {
      $actual = (new \ReflectionProperty(DatabaseStorage::class, $property))->getValue($this->activeConfig);
      if ($actual !== $expected) {
        throw new ProtectedDraftRefusal('The workflow storage is not bound to the locked database.');
      }
    }
    $options = (new \ReflectionProperty(DatabaseStorage::class, 'options'))->getValue($this->activeConfig);
    if ($options) {
      throw new ProtectedDraftRefusal('Workflow storage with alternate query options is not supported.');
    }
  }

  /**
   * Keeps transaction cache entries private.
   *
   * Keeps uncommitted node and moderation cache entries private to the
   * transaction.
   */
  private function isolateCaches(SqlContentEntityStorage $storage): void {
    $bindings = [];
    foreach ([
      [ContentEntityStorageBase::class, 'cacheBackend', new NullBackend('cinatra_protected_draft')],
      [EntityStorageBase::class, 'memoryCache', new MemoryCache($this->time)],
    ] as [$class, $name, $replacement]) {
      $property = new \ReflectionProperty($class, $name);
      $bindings[] = [$property, $property->getValue($storage), $replacement];
    }
    $this->privateCaches[] = [$storage, $bindings];
    foreach ($bindings as [$property, , $replacement]) {
      $property->setValue($storage, $replacement);
    }
  }

  /**
   * Compares injected handlers with the global handlers Core access uses.
   *
   * This stateless identity assertion deliberately reads the global registry.
   * Merely checking an injected container could miss alternate handlers while
   * Core moderation and text-format access still read the real site services.
   */
  private static function assertSiteHandlers(ConfigFactoryInterface $config_factory, EntityTypeManagerInterface $entity_type_manager): void {
    if (\Drupal::service('config.factory') !== $config_factory
      || \Drupal::entityTypeManager() !== $entity_type_manager) {
      throw new ProtectedDraftRefusal('The protected edit must use the site handlers actual access checks consume.');
    }
  }

  /**
   * Restores shared cache backends safely.
   *
   * Restores shared cache backends after commit or rollback without copying
   * private entries.
   */
  private function restoreCaches(): void {
    foreach (array_reverse($this->privateCaches) as [$storage, $bindings]) {
      foreach ($bindings as [$property, $original]) {
        $property->setValue($storage, $original);
        if ($property->getName() === 'memoryCache') {
          // Shared request caches must not retain the pre-save entity. Only
          // invalidation is allowed; never copy private transaction entries.
          $original->invalidateTags(['entity.memory_cache:' . $storage->getEntityType()->id()]);
        }
      }
    }
    $this->privateCaches = [];
  }

  /**
   * Reads the actual stored default revision.
   *
   * Reads native stored default revision values without load hooks or shared
   * caches.
   */
  private function hydrateDefault(SqlContentEntityStorage $storage, int $id): ?ContentEntityInterface {
    return $this->hydrate($storage, 'getFromStorage', $id);
  }

  /**
   * Reads the actual stored exact revision.
   *
   * Reads native stored exact revision values without load hooks or shared
   * caches.
   */
  private function hydrateRevision(SqlContentEntityStorage $storage, int $revision): ?ContentEntityInterface {
    return $this->hydrate($storage, 'doLoadMultipleRevisionsFieldItems', $revision);
  }

  /**
   * Requires native SQL hydrators and reads mapped stored field items directly.
   */
  private function hydrate(SqlContentEntityStorage $storage, string $method, int $id): ?ContentEntityInterface {
    $this->assertSqlStorageConnection($storage);
    // These native hydrators deserialize mapped field items, but do not run
    // public entity-load hooks or publish entries in shared revision caches.
    $methods = [$method, 'mapFromStorageRecords', 'buildQuery', 'loadFromDedicatedTables'];
    // Drupal 10.3 calls this virtual loader during hydration. It is removed
    // in 12, so check native ownership when present rather than require it.
    if (method_exists($storage, 'loadFromSharedTables')) {
      $methods[] = 'loadFromSharedTables';
    }
    foreach ($methods as $name) {
      $reflection = new \ReflectionMethod($storage, $name);
      if ($reflection->getDeclaringClass()->getName() !== SqlContentEntityStorage::class) {
        throw new ProtectedDraftRefusal('The site overrides the native stored-value hydrator.');
      }
    }
    $entities = (new \ReflectionMethod($storage, $method))->invoke($storage, [$id]);
    $entity = $entities[$id] ?? NULL;
    if ($entity instanceof ContentEntityInterface) {
      $entity->updateLoadedRevisionId();
      return $entity;
    }
    return NULL;
  }

  /**
   * Reads the latest stored node revision identifier.
   */
  private function latestRevisionId(SqlContentEntityStorage $storage, int $nid): int {
    $type = $storage->getEntityType();
    $query = $this->database->select($type->getRevisionTable(), 'r');
    $query->addExpression('MAX([' . $type->getKey('revision') . '])', 'latest');
    return (int) $query->condition($type->getKey('id'), $nid)->execute()->fetchField();
  }

  /**
   * Binds actual stored moderation translations.
   *
   * Binds each translation to its actual stored moderation revision and
   * workflow.
   */
  private function bindStoredModeration(NodeInterface $node, mixed $workflow): void {
    if ($workflow === NULL) {
      return;
    }
    foreach ($this->storedModerationStates($node, $workflow) as $language => $state) {
      if ($state === NULL) {
        throw new ProtectedDraftRefusal('A stored moderation state is missing in the exact page language.');
      }
      // Notify FALSE binds the computed value without changing stored status or
      // default-revision flags. Never synthesize a missing language
      // translation.
      $node->getTranslation($language)->get('moderation_state')->setValue([['value' => $state]], FALSE);
    }
  }

  /**
   * Refuses a save that moved another translation's moderation state.
   *
   * The moderation state is not a stored node field, so the scope check does
   * not see it; it is read from the moderation state records of the revision
   * before and after the save. Only the edited translation's state may
   * change (the service checks it against the requested state).
   */
  private function assertOtherModerationStatesKept(array $before, array $after, string $language): void {
    foreach ($before as $code => $state) {
      if ($code !== $language && ($after[$code] ?? NULL) !== $state) {
        throw new ProtectedDraftRefusal('The stored draft changed an unrequested field or another translation.');
      }
    }
  }

  /**
   * Reads each translation's stored moderation state of a page revision.
   *
   * From the moderation state records bound to this exact revision, with the
   * hook-free reader. NULL for a translation without a record; an empty list
   * for an unmoderated page.
   *
   * @return array
   *   Moderation state per language code.
   */
  private function storedModerationStates(NodeInterface $node, mixed $workflow): array {
    if ($workflow === NULL) {
      return [];
    }
    $states = [];
    $storage = $this->entityTypeManager->getStorage('content_moderation_state');
    $this->assertSqlStorageConnection($storage);
    foreach ($node->getTranslationLanguages() as $language => $unused) {
      $revisions = $storage->getQuery()->accessCheck(FALSE)
        ->condition('content_entity_type_id', 'node')
        ->condition('content_entity_id', (int) $node->id())
        ->condition('content_entity_revision_id', (int) $node->getRevisionId())
        ->condition('workflow', $workflow->id())
        ->condition('langcode', $language)
        ->allRevisions()->sort('revision_id', 'DESC')->range(0, 1)->execute();
      $revision = key($revisions);
      $stored = $revision ? $this->hydrateRevision($storage, (int) $revision) : NULL;
      if (!$stored || !$stored->hasTranslation($language)) {
        $states[$language] = NULL;
        continue;
      }
      $translation = $stored->getTranslation($language);
      if ($translation->language()->getId() !== $language
        || $translation->get('content_entity_type_id')->value !== 'node'
        || (int) $translation->get('content_entity_id')->value !== (int) $node->id()
        || (int) $translation->get('content_entity_revision_id')->value !== (int) $node->getRevisionId()
        || $translation->get('workflow')->target_id !== $workflow->id()) {
        throw new ProtectedDraftRefusal('The stored moderation revision is not bound to this page revision and language.');
      }
      $state = $translation->get('moderation_state')->value;
      if (!is_string($state) || !$workflow->getTypePlugin()->hasState($state)) {
        throw new ProtectedDraftRefusal('The stored moderation state is not in the locked workflow.');
      }
      $states[$language] = $state;
    }
    return $states;
  }

  /**
   * Checks the native dependency contract.
   *
   * Checks fresh filter configuration and access for every proposed text
   * format.
   */
  private function assertTextFormatAccess(NodeInterface $node, string $field): void {
    if (!in_array($node->getFieldDefinition($field)->getType(), ['text', 'text_long', 'text_with_summary'], TRUE)) {
      return;
    }
    $this->bindFilterSettings();
    $this->entityTypeManager->getAccessControlHandler('filter_format')->resetCache();
    // The normalised items only: an item the field treats as empty (a clear)
    // has no format to require.
    foreach ($this->normalisedItems($node, $field) as $item) {
      $format_id = $item['format'] ?? NULL;
      if (!is_string($format_id) || $format_id === '') {
        throw new ProtectedDraftRefusal('An explicit permitted text format is required.');
      }
      $raw = $this->activeConfig->read('filter.format.' . $format_id);
      $format = $this->entityTypeManager->getStorage('filter_format')->load($format_id);
      if (!$format || !is_array($raw) || $format->toArray() != $raw || !$format->status()
        || !$format->access('use', $this->account, TRUE)->isAllowed()) {
        throw new ProtectedDraftRefusal('The proposed text format is not permitted.');
      }
    }
  }

  /**
   * Returns the native node storage bound to the protected database.
   */
  private function nodeStorage(): SqlContentEntityStorage {
    $storage = $this->entityTypeManager->getStorage('node');
    $this->assertSqlStorageConnection($storage);
    return $storage;
  }

  /**
   * Rejects storage handlers connected to a different database.
   */
  private function assertSqlStorageConnection(mixed $storage): void {
    if (!$storage instanceof SqlContentEntityStorage) {
      throw new ProtectedDraftRefusal('The entity storage does not support protected revision locking.');
    }
    $connection = (new \ReflectionProperty(SqlContentEntityStorage::class, 'database'))->getValue($storage);
    if ($connection !== $this->database) {
      throw new ProtectedDraftRefusal('The entity storage is not bound to the locked database.');
    }
  }

  /**
   * Requires transactional InnoDB tables for protected MySQL writes.
   *
   * SHOW CREATE TABLE still opens the target table first, as this check
   * always did. The engine is read from information_schema.TABLES instead
   * of that statement's text: Drupal runs MySQL and MariaDB connections in
   * the ANSI sql_mode, and in that mode MariaDB prints SHOW CREATE TABLE
   * without its ENGINE= option. The table is the one Drupal expands the
   * placeholder to, in its schema or the current database. The dictionary
   * compares names without regard to case, so exactly one row must match
   * the schema and the table name byte for byte.
   */
  private function assertInnoDb(string $table): void {
    if (!preg_match('/\A[a-zA-Z0-9_]+\z/', $table)) {
      throw new ProtectedDraftRefusal('The table mapping is not supported.');
    }
    $expanded = str_replace(['"', '`'], '', $this->database->prefixTables('{' . $table . '}'));
    if (!preg_match('/\A(?:([a-zA-Z0-9_]+)\.)?([a-zA-Z0-9_]+)\z/', $expanded, $parts)) {
      throw new ProtectedDraftRefusal('The table mapping is not supported.');
    }
    $schema = $parts[1] === '' ? NULL : $parts[1];
    $name = $parts[2];
    if (!$this->database->query('SHOW CREATE TABLE {' . $table . '}')->fetchAssoc()) {
      throw new ProtectedDraftRefusal('Protected revisions require transactional InnoDB tables.');
    }
    $statement = $this->database->query('SELECT TABLE_SCHEMA AS schema_name, TABLE_NAME AS table_name, ENGINE AS table_engine, DATABASE() AS current_db FROM information_schema.TABLES WHERE TABLE_SCHEMA = COALESCE(:schema, DATABASE()) AND TABLE_NAME = :name', [
      ':schema' => $schema,
      ':name' => $name,
    ]);
    $matches = [];
    // One row at a time: fetchAll() takes a PDO mode on Drupal 10 and a
    // FetchAs enum on Drupal 11.4, while fetchAssoc() is the same on both.
    while (is_array($row = $statement->fetchAssoc())) {
      $expected_schema = $schema ?? ($row['current_db'] ?? NULL);
      if (is_string($expected_schema) && $expected_schema !== ''
        && ($row['schema_name'] ?? NULL) === $expected_schema && ($row['table_name'] ?? NULL) === $name) {
        $matches[] = $row;
      }
    }
    $engine = count($matches) === 1 ? ($matches[0]['table_engine'] ?? NULL) : NULL;
    if (!is_string($engine) || strcasecmp($engine, 'InnoDB') !== 0) {
      throw new ProtectedDraftRefusal('Protected revisions require transactional InnoDB tables.');
    }
  }

  /**
   * Exhausts a locking query without retaining a full result set.
   */
  private function consume(object $statement): void {
    while ($statement->fetchField() !== FALSE) {
      // Hold SQL locks until the outer transaction commits, without a full
      // copy.
    }
  }

  /**
   * Requires the requested node to be owned by this transaction.
   */
  private function assertLocked(int $nid): void {
    if ($this->lockedNode !== $nid || !$this->database->inTransaction()) {
      throw new ProtectedDraftRefusal('The page is not inside its protected transaction.');
    }
    $this->assertActiveTransaction();
  }

  /**
   * Reads the native client transaction state.
   */
  private function transactionState(): ClientConnectionTransactionState {
    $property = new \ReflectionProperty(TransactionManagerBase::class, 'connectionTransactionState');
    return $property->getValue($this->database->transactionManager());
  }

  /**
   * Requires the original root transaction and native database connection.
   */
  private function assertActiveTransaction(): void {
    $this->assertOwnedActiveRoot();
    if (!$this->clientTransactionActive()) {
      throw new ProtectedDraftRefusal('The protected root transaction is no longer active; inspect the page before retrying.');
    }
    // An accepted physical-state probe cannot replace the original manager,
    // native client or root entry that was bound before the transaction began.
    $this->assertOwnedActiveRoot();
  }

  /**
   * Requires the exact original manager, client and active root stack entry.
   */
  private function assertOwnedActiveRoot(): void {
    $manager = $this->database->transactionManager();
    if ($this->ownedTransactionManager === NULL || $manager !== $this->ownedTransactionManager
      || $this->ownedClient === NULL || $this->database->getClientConnection() !== $this->ownedClient) {
      throw new ProtectedDraftRefusal('The protected root transaction is no longer active; inspect the page before retrying.');
    }
    $stack = (new \ReflectionProperty(TransactionManagerBase::class, 'stack'))->getValue($manager);
    if ($this->transactionState() !== ClientConnectionTransactionState::Active
      || $manager->stackDepth() !== 1
      || $this->ownedTransaction === NULL || $this->ownedTransactionId === NULL
      || !isset($stack[$this->ownedTransactionId])
      || $stack[$this->ownedTransactionId]->name !== $this->ownedTransaction->name()) {
      throw new ProtectedDraftRefusal('The protected root transaction is no longer active; inspect the page before retrying.');
    }
  }

  /**
   * Reads physical state, including Core's SQL-opened legacy SQLite root.
   */
  private function clientTransactionActive(bool $after_commit = FALSE): bool {
    $client = $this->ownedClient;
    if ($client === NULL || $this->database->getClientConnection() !== $client) {
      throw new ProtectedDraftRefusal('The native database client changed during the protected edit.');
    }
    if ($client->inTransaction()) {
      return TRUE;
    }
    if ($this->database->driver() !== 'sqlite'
      || get_class($client) !== 'Drupal\sqlite\Driver\Database\sqlite\PDOConnection') {
      return FALSE;
    }
    // Core's legacy PDOConnection opens its IMMEDIATE root with raw SQL. PDO
    // may report FALSE for that root. Only the canonical, native exception
    // protocol can supply physical state; an arbitrary query error cannot.
    if ((new \ReflectionMethod($client, 'exec'))->getDeclaringClass()->getName() !== \PDO::class
      || (new \ReflectionMethod($client, 'inTransaction'))->getDeclaringClass()->getName() !== \PDO::class
      || $client->getAttribute(\PDO::ATTR_ERRMODE) !== \PDO::ERRMODE_EXCEPTION) {
      throw new ProtectedDraftRefusal('The SQLite transaction state cannot be verified with this client.');
    }
    $begin = $after_commit ? 'BEGIN DEFERRED TRANSACTION' : 'BEGIN IMMEDIATE TRANSACTION';
    // A DEFERRED empty probe after commit takes no new writer lock. Its
    // success proves absence, the inverse of the expected precommit error.
    return self::probeLegacySqliteTransaction(
      static fn() => $client->exec($begin),
      static fn() => $client->exec('ROLLBACK'),
    );
  }

  /**
   * Interprets only the native nesting error and cleans an empty probe.
   */
  private static function probeLegacySqliteTransaction(callable $begin, callable $rollback): bool {
    try {
      $started = $begin();
    }
    catch (\Throwable $error) {
      if ($error instanceof \PDOException && $error->getCode() === 'HY000'
        && $error->errorInfo === ['HY000', 1, 'cannot start a transaction within a transaction']) {
        return TRUE;
      }
      throw new ProtectedDraftRefusal('The SQLite transaction state cannot be verified.', 0, $error);
    }
    if (!is_int($started) || $started < 0) {
      throw new ProtectedDraftRefusal('The SQLite transaction probe did not start reliably.');
    }
    // A native exec result of integer zero is success, not FALSE. This is an
    // EMPTY probe, never the original owned root; clean it before returning.
    try {
      $finished = $rollback();
    }
    catch (\Throwable $error) {
      throw new ProtectedDraftRefusal('The SQLite transaction probe could not be cleaned up.', 0, $error);
    }
    if (!is_int($finished) || $finished < 0) {
      throw new ProtectedDraftRefusal('The SQLite transaction probe could not be cleaned up.');
    }
    return FALSE;
  }

  /**
   * Checks the exact translation, node access and requested field access.
   */
  private function readableTranslation(mixed $node, string $language, array $fields): NodeInterface {
    if (!$node instanceof NodeInterface || !$node->hasTranslation($language)) {
      throw new ProtectedDraftRefusal('The exact page translation is not available.');
    }
    $translation = $node->getTranslation($language);
    if ($translation->language()->getId() !== $language
      || !$translation->access('view', $this->account, TRUE)->isAllowed()) {
      throw new ProtectedDraftRefusal('The page preimage is not readable in this language.');
    }
    foreach ($fields as $field) {
      if (!$translation->hasField($field)) {
        throw new ProtectedDraftRefusal('A requested field does not exist on this page.');
      }
      if (!$translation->get($field)->access('view', $this->account, TRUE)->isAllowed()) {
        throw new ProtectedDraftRefusal('A requested stored field is not readable.');
      }
    }
    return $translation;
  }

  /**
   * Lists the translation languages only when the account may view each one.
   *
   * Each translation of the default revision takes the view check of the
   * requested translation. Naming a translation the account may not view would
   * disclose it, and a list without it would make a multilingual page look
   * single-language, so one unviewable translation yields NULL (no list).
   *
   * @return string[]|null
   *   The sorted language codes, or NULL when one translation is not viewable.
   */
  private function viewableTranslationLanguages(NodeInterface $node): ?array {
    $languages = [];
    foreach (array_keys($node->getTranslationLanguages()) as $langcode) {
      $langcode = (string) $langcode;
      $translation = $node->getTranslation($langcode);
      if ($translation->language()->getId() !== $langcode
        || !$translation->access('view', $this->account, TRUE)->isAllowed()) {
        return NULL;
      }
      $languages[] = $langcode;
    }
    sort($languages, SORT_STRING);
    return $languages === [] ? NULL : $languages;
  }

  /**
   * Allows only supported, writable fields in the requested translation.
   */
  private function editableField(NodeInterface $node, string $field): bool {
    $reserved = [
      'nid',
      'vid',
      'uuid',
      'type',
      'langcode',
      'status',
      'moderation_state',
      'uid',
      'created',
      'changed',
      'revision_uid',
      'revision_timestamp',
      'revision_log',
      'revision_default',
      'revision_translation_affected',
      'default_langcode',
      'content_translation_source',
      'content_translation_outdated',
    ];
    if (in_array($field, $reserved, TRUE) || !$node->hasField($field)) {
      return FALSE;
    }
    $definition = $node->getFieldDefinition($field);
    return !$definition->isComputed() && !$definition->isReadOnly()
      && $definition->getFieldStorageDefinition()->isRevisionable()
      && ($node->isDefaultTranslation() || $definition->isTranslatable());
  }

  /**
   * Returns the typed-data type of each property of the requested fields.
   */
  private function propertyTypes(NodeInterface $node, array $fields): array {
    $types = [];
    foreach ($fields as $field) {
      $types[$field] = [];
      foreach ($node->getFieldDefinition($field)->getFieldStorageDefinition()->getPropertyDefinitions() as $name => $property) {
        $types[$field][$name] = $property->getDataType();
      }
    }
    return $types;
  }

  /**
   * Reads the requested stored field item values.
   */
  private function values(NodeInterface $node, array $fields): array {
    $values = [];
    foreach ($fields as $field) {
      $values[$field] = $node->get($field)->getValue();
    }
    return $values;
  }

  /**
   * Loads the unique effective workflow from fresh locked configuration.
   */
  private function workflowFor(NodeInterface $node): mixed {
    $this->workflowConfig = NULL;
    if (!$this->moduleHandler->moduleExists('content_moderation')) {
      return NULL;
    }
    $matched = [];
    $this->configuration['workflows'] = $this->rawConfiguration('workflows.workflow.');
    foreach ($this->configuration['workflows'] as $name => $data) {
      if (is_array($data) && ($data['type'] ?? NULL) === 'content_moderation'
        && in_array($node->bundle(), $data['type_settings']['entity_types']['node'] ?? [], TRUE)) {
        $matched[$name] = $data;
      }
    }
    if (!$matched) {
      return NULL;
    }
    if (count($matched) !== 1) {
      throw new ProtectedDraftRefusal('The page workflow assignment is ambiguous.');
    }
    $name = array_key_first($matched);
    $raw = $matched[$name];
    $bundle = $this->bundleInfo->getBundleInfo('node')[$node->bundle()] ?? [];
    if (($bundle['workflow'] ?? NULL) !== ($raw['id'] ?? NULL)) {
      throw new ProtectedDraftRefusal('The moderation handler has a stale workflow assignment.');
    }
    $this->configFactory->reset($name);
    $storage = $this->entityTypeManager->getStorage('workflow');
    $storage->resetCache([$raw['id']]);
    $workflow = $storage->load($raw['id']);
    if (!$workflow || $workflow->toArray() != $raw) {
      throw new ProtectedDraftRefusal('The cached or overridden workflow differs from its locked configuration.');
    }
    $this->workflowConfig = $raw;
    return $workflow;
  }

  /**
   * Binds workflow and complete field definitions to one comparison token.
   */
  private function workflowFingerprint(array $definitions): string {
    $fields = [];
    foreach ($definitions as $name => $definition) {
      $fields[$name] = [
        'type' => $definition->getType(),
        'revisionable' => $definition->getFieldStorageDefinition()->isRevisionable(),
        'translatable' => $definition->isTranslatable(),
        'computed' => $definition->isComputed(),
        'read_only' => $definition->isReadOnly(),
        'settings' => $definition->getSettings(),
        'required' => $definition->isRequired(),
        'cardinality' => $definition->getFieldStorageDefinition()->getCardinality(),
        'constraints' => $definition->getConstraints(),
        'item_constraints' => $definition->getItemDefinition()->getConstraints(),
        'storage_constraints' => $definition->getFieldStorageDefinition()->getConstraints(),
        'default_value' => $definition->getDefaultValueLiteral(),
      ];
    }
    return $this->fingerprint([
      'workflow' => $this->workflowConfig,
      'fields' => $fields,
      'configuration' => $this->configuration,
    ]);
  }

  /**
   * Checks fresh complete field definitions.
   *
   * Rejects cached field definitions that differ from locked active
   * configuration.
   */
  private function assertFreshFieldConfiguration(NodeInterface $node): void {
    $definitions = $node->getFieldDefinitions();
    $fields = $overrides = $storages = [];
    foreach ($definitions as $definition) {
      if (method_exists($definition, 'getConfigDependencyName') && method_exists($definition, 'toArray')) {
        $name = $definition->getConfigDependencyName();
        if (str_starts_with($name, 'field.field.')) {
          $fields[$name] = $definition->toArray();
        }
        else {
          $overrides[$name] = $definition->toArray();
        }
      }
    }
    foreach ($this->fieldManager->getFieldStorageDefinitions('node') as $definition) {
      if (method_exists($definition, 'getConfigDependencyName') && method_exists($definition, 'toArray')) {
        $storages[$definition->getConfigDependencyName()] = $definition->toArray();
      }
    }
    $raw_fields = $this->rawConfiguration('field.field.node.' . $node->bundle() . '.');
    $raw_storages = $this->rawConfiguration('field.storage.node.');
    $raw_overrides = $this->rawConfiguration('core.base_field_override.node.' . $node->bundle() . '.');
    ProtectedDraftConfiguration::assertSameSet($raw_fields, $fields);
    ProtectedDraftConfiguration::assertSameSet($raw_storages, $storages);
    $active_storages = [];
    $actual_definitions = (new \ReflectionProperty(SqlContentEntityStorage::class, 'fieldStorageDefinitions'))->getValue($this->nodeStorage());
    foreach ($actual_definitions as $definition) {
      if (method_exists($definition, 'getConfigDependencyName') && method_exists($definition, 'toArray')) {
        $active_storages[$definition->getConfigDependencyName()] = $definition->toArray();
      }
    }
    // Actual installed SQL definitions must agree too, including additions.
    // The last-installed snapshot lacks config metadata such as dependencies,
    // so only its schema-relevant properties are bound to the raw config.
    // The complete raw config is still bound to the field manager above.
    ProtectedDraftConfiguration::assertSameInstalledStorageSet($raw_storages, $active_storages);
    ProtectedDraftConfiguration::assertSameSet($raw_overrides, $overrides);
    $bundle_name = 'node.type.' . $node->bundle();
    $raw_bundle = $this->activeConfig->read($bundle_name);
    $bundle = $this->entityTypeManager->getStorage('node_type')->load($node->bundle());
    if (!$bundle || !is_array($raw_bundle)) {
      throw new ProtectedDraftRefusal('The page bundle configuration is unavailable.');
    }
    ProtectedDraftConfiguration::assertSameSet([$bundle_name => $raw_bundle], [$bundle_name => $bundle->toArray()]);
    $mapping = $this->nodeStorage()->getTableMapping();
    $tables = [];
    foreach ($mapping->getTableNames() as $name) {
      $tables[$name] = ['columns' => $mapping->getAllColumns($name), 'fields' => $mapping->getFieldNames($name)];
    }
    $this->configuration += ['workflows' => []];
    $this->configuration['fields'] = $raw_fields;
    $this->configuration['storages'] = $raw_storages;
    $this->configuration['overrides'] = $raw_overrides;
    $this->configuration['bundle'] = $raw_bundle;
    $this->configuration['table_mapping'] = $tables;
    if ($this->moduleHandler->moduleExists('filter')) {
      $this->bindFilterSettings();
      $this->configuration['text_formats'] = $this->rawConfiguration('filter.format.');
    }
  }

  /**
   * Requires fresh filter settings before format access checks.
   */
  private function bindFilterSettings(): void {
    $raw = $this->activeConfig->read('filter.settings');
    if (!is_array($raw)) {
      throw new ProtectedDraftRefusal('The locked text-format configuration is unavailable.');
    }
    // get() includes overrides, exactly as isFallbackFormat() consumes it.
    // getRawData()/factory reset alone would miss an effective stale fallback.
    $effective = $this->configFactory->get('filter.settings')->get();
    ProtectedDraftConfiguration::assertSameSet(['filter.settings' => $raw], ['filter.settings' => $effective]);
    $this->configuration['filter_settings'] = $raw;
  }

  /**
   * Reads active configuration directly from the locked backend.
   */
  private function rawConfiguration(string $prefix): array {
    $result = [];
    foreach ($this->activeConfig->listAll($prefix) as $name) {
      $raw = $this->activeConfig->read($name);
      if (!is_array($raw)) {
        throw new ProtectedDraftRefusal('The locked configuration is incomplete.');
      }
      $result[$name] = $raw;
    }
    return $result;
  }

  /**
   * Creates a deterministic token for a complete configuration value.
   */
  private function fingerprint(array $value): string {
    return ProtectedDraftConfiguration::fingerprint($value);
  }

}

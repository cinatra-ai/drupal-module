<?php

declare(strict_types=1);

namespace Drupal\Tests\cinatra\Kernel;

use Drupal\Core\Logger\RfcLoggerTrait;
use Drupal\KernelTests\KernelTestBase;
use Drupal\language\Entity\ConfigurableLanguage;
use Drupal\node\Entity\Node;
use Drupal\node\Entity\NodeType;
use Drupal\node\NodeInterface;
use GuzzleHttp\Client;
use GuzzleHttp\Handler\MockHandler;
use GuzzleHttp\HandlerStack;
use GuzzleHttp\Middleware;
use GuzzleHttp\Psr7\Response;
use Psr\Log\LoggerInterface;

/**
 * The publish webhook is decided and built from the committed state.
 *
 * Saves real nodes in real transactions and savepoints, then runs the queued
 * shutdown callbacks against a recording HTTP client.
 *
 * @group cinatra
 */
final class PublishWebhookCommittedStateTest extends KernelTestBase {

  /**
   * {@inheritdoc}
   */
  protected static $modules = [
    'system', 'user', 'field', 'text', 'filter', 'node', 'language', 'cinatra',
  ];

  /**
   * The requests the emitter sent.
   *
   * @var array<int, array<string, mixed>>
   */
  private array $history = [];

  /**
   * The number of shutdown callbacks registered before the test.
   *
   * @var int
   */
  private int $callbackCount;

  /**
   * {@inheritdoc}
   */
  protected function setUp(): void {
    parent::setUp();
    $this->installConfig(['system', 'node', 'cinatra']);
    $this->installSchema('node', ['node_access']);
    $this->installEntitySchema('user');
    $this->installEntitySchema('node');
    NodeType::create(['type' => 'plain', 'name' => 'Plain'])->save();
    // The loopback host needs no name lookup in the request guard.
    $this->config('cinatra.settings')
      ->set('cinatra_url', 'http://localhost:3000')
      ->set('webhook_secret', 'whsec_' . base64_encode(str_repeat('k', 32)))
      ->set('webhook_binding_id', 'binding-1')
      ->set('instance_id', 'instance-1')
      ->save();
    $stack = HandlerStack::create(new MockHandler(array_fill(0, 10, new Response(200))));
    $stack->push(Middleware::history($this->history));
    $this->container->set('http_client', new Client(['handler' => $stack]));
    $this->callbackCount = count(drupal_register_shutdown_function());
  }

  /**
   * {@inheritdoc}
   */
  protected function tearDown(): void {
    $callbacks = &drupal_register_shutdown_function();
    array_splice($callbacks, $this->callbackCount);
    parent::tearDown();
  }

  /**
   * A publish rolled back to a savepoint sends nothing when the root commits.
   */
  public function testPublishInRolledBackSavepointSendsNothing(): void {
    $node = $this->draft();
    $root = $this->container->get('database')->startTransaction();
    $savepoint = $this->container->get('database')->startTransaction();
    $this->publish($node);
    $savepoint->rollBack();
    unset($savepoint, $root);
    $this->assertFalse($this->stored($node)->isPublished());
    $this->assertSame([], $this->sent());
  }

  /**
   * A rolled-back republish of an edited page sends nothing.
   *
   * The page is published before and after, and has a new revision: only the
   * lost publish itself tells that nothing was published here.
   */
  public function testRolledBackRepublishOfPublishedPageSendsNothing(): void {
    $node = $this->draft();
    $this->publish($node);
    $this->assertCount(1, $this->sent());
    $root = $this->container->get('database')->startTransaction();
    $node->setTitle('Edited')->setNewRevision();
    $node->save();
    $savepoint = $this->container->get('database')->startTransaction();
    $this->unpublish($node);
    $this->publish($node);
    $savepoint->rollBack();
    unset($savepoint, $root);
    $this->assertTrue($this->stored($node)->isPublished());
    $this->assertSame([], $this->sent());
  }

  /**
   * An unpublish rolled back to a savepoint leaves the publish standing.
   */
  public function testRolledBackUnpublishKeepsThePublish(): void {
    $node = $this->draft();
    $root = $this->container->get('database')->startTransaction();
    $this->publish($node);
    $savepoint = $this->container->get('database')->startTransaction();
    $node->setTitle('Never stored');
    $this->unpublish($node);
    $savepoint->rollBack();
    unset($savepoint, $root);
    $this->assertSame(['Draft'], array_column($this->sent(), 'title'));
  }

  /**
   * A later save of the same revision in the transaction sets the title.
   */
  public function testLaterSaveOfTheSameRevisionIsReported(): void {
    $node = $this->draft();
    $root = $this->container->get('database')->startTransaction();
    $this->publish($node);
    $revision = $node->getRevisionId();
    $node->setTitle('Final title')->save();
    $this->assertSame($revision, $node->getRevisionId());
    // An unsaved change of the object is not part of the committed page.
    $node->setTitle('Never saved');
    unset($root);
    $this->assertSame(['Final title'], array_column($this->sent(), 'title'));
  }

  /**
   * A publish undone in the same transaction sends nothing.
   */
  public function testPublishThenUnpublishSendsNothing(): void {
    $node = $this->draft();
    $root = $this->container->get('database')->startTransaction();
    $this->publish($node);
    $this->unpublish($node);
    unset($root);
    $this->assertFalse($this->stored($node)->isPublished());
    $this->assertSame([], $this->sent());
  }

  /**
   * An in-place republish of the same revision is an event of its own.
   */
  public function testInPlaceRepublishHasItsOwnId(): void {
    $node = $this->draft();
    $this->publish($node);
    $revision = $node->getRevisionId();
    $this->unpublish($node);
    $this->publish($node);
    $this->assertSame($revision, $node->getRevisionId());
    $ids = array_column($this->sent(), 'webhook-id');
    $this->assertCount(2, $ids);
    $this->assertNotSame($ids[0], $ids[1]);
  }

  /**
   * Several publishes of a page in one transaction are one event.
   */
  public function testRepeatedPublishInOneTransactionSendsOnce(): void {
    $node = $this->draft();
    $root = $this->container->get('database')->startTransaction();
    $this->publish($node);
    $this->unpublish($node);
    $this->publish($node);
    unset($root);
    $this->assertCount(1, $this->sent());
  }

  /**
   * A page created published, and a plain publish, each send one event.
   *
   * A published page's edit and a rolled-back root send none.
   */
  public function testUnchangedCases(): void {
    $node = Node::create(['type' => 'plain', 'title' => 'New page', 'status' => 1]);
    $node->save();
    $sent = $this->sent();
    $this->assertSame(['New page'], array_column($sent, 'title'));
    $this->assertSame([(int) $node->id()], array_column($sent, 'nodeId'));
    $node->setTitle('Edited')->save();
    $this->assertSame([], $this->sent());

    $draft = $this->draft();
    $root = $this->container->get('database')->startTransaction();
    $this->publish($draft);
    $root->rollBack();
    unset($root);
    $this->assertSame([], $this->sent());

    $draft = $this->draft();
    $this->publish($draft);
    $this->assertSame(['Draft'], array_column($this->sent(), 'title'));
  }

  /**
   * A page published and deleted in one transaction sends nothing.
   */
  public function testPublishThenDeleteSendsNothing(): void {
    $node = $this->draft();
    $root = $this->container->get('database')->startTransaction();
    $this->publish($node);
    $node->delete();
    unset($root);
    $this->assertNull(Node::load($node->id()));
    $this->assertSame([], $this->sent());
  }

  /**
   * An unpublish that another request commits next does not drop the event.
   */
  public function testLaterUnpublishDoesNotDropTheEvent(): void {
    $node = $this->draft();
    $root = $this->container->get('database')->startTransaction();
    $this->commitRightAfter($node, ['status' => 0]);
    $this->publish($node);
    unset($root);
    $this->assertFalse($this->stored($node)->isPublished());
    $this->assertSame(['Draft'], array_column($this->sent(), 'title'));
  }

  /**
   * A publication that another request commits next is not reported here.
   */
  public function testLaterPublicationIsNotReportedAsThisOne(): void {
    $node = $this->draft();
    $root = $this->container->get('database')->startTransaction();
    $this->commitRightAfter($node, ['title' => 'Second publication']);
    $this->publish($node);
    unset($root);
    $this->assertSame('Second publication', $this->stored($node)->label());
    $this->assertSame(['Draft'], array_column($this->sent(), 'title'));
  }

  /**
   * A failed read of the markers is logged and leaves the save alone.
   */
  public function testFailedMarkerReadIsLogged(): void {
    $logger = new class() implements LoggerInterface {
      use RfcLoggerTrait;

      /**
       * The messages of the module's channel.
       *
       * @var string[]
       */
      public array $messages = [];

      /**
       * {@inheritdoc}
       */
      public function log($level, string|\Stringable $message, array $context = []): void {
        if (($context['channel'] ?? '') === 'cinatra') {
          $this->messages[] = (string) $message;
        }
      }

    };
    $this->container->get('logger.factory')->addLogger($logger);
    $node = $this->draft();
    $database = $this->container->get('database');
    $root = $database->startTransaction();
    $database->transactionManager()->addPostTransactionCallback(static function () use ($database): void {
      $database->schema()->renameTable('key_value', 'key_value_gone');
    });
    $this->publish($node);
    $later = FALSE;
    $database->transactionManager()->addPostTransactionCallback(static function () use (&$later): void {
      $later = TRUE;
    });
    unset($root);
    $this->assertTrue($later, 'The callbacks after the failed read still run.');
    $this->assertTrue($this->stored($node)->isPublished());
    $this->assertSame([], $this->sent());
    $this->assertSame(['Cinatra publish webhook: the publish markers could not be read or removed.'], $logger->messages);
  }

  /**
   * A save through another translation still updates the published one's event.
   */
  public function testPublishedTranslationIsReportedAsCommitted(): void {
    ConfigurableLanguage::createFromLangcode('fr')->save();
    $node = $this->draft();
    $node->addTranslation('fr', ['title' => 'Brouillon', 'status' => 0])->save();
    $root = $this->container->get('database')->startTransaction();
    $node->getTranslation('fr')->setPublished()->save();
    $node->getTranslation('fr')->setTitle('Titre final');
    $node->getUntranslated()->save();
    unset($root);
    $this->assertSame(['Titre final'], array_column($this->sent(), 'title'));
  }

  /**
   * No publish marker is left behind once the transaction has ended.
   */
  public function testNoMarkerIsLeft(): void {
    $this->publish($this->draft());
    $this->assertCount(1, $this->sent());
    $left = $this->container->get('database')->select('key_value', 'k')
      ->condition('collection', 'cinatra.publish_webhook')
      ->countQuery()->execute()->fetchField();
    $this->assertSame(0, (int) $left);
  }

  /**
   * Creates an unpublished page.
   */
  private function draft(): NodeInterface {
    $node = Node::create(['type' => 'plain', 'title' => 'Draft', 'status' => 0]);
    $node->save();
    return $node;
  }

  /**
   * Changes the stored page right after the open transaction has committed.
   *
   * Stands for another request whose transaction commits before this one's
   * callbacks run. Call it before the publish, so that it runs first.
   *
   * @param \Drupal\node\NodeInterface $node
   *   The page.
   * @param array<string, int|string> $values
   *   The column values to store.
   */
  private function commitRightAfter(NodeInterface $node, array $values): void {
    $database = $this->container->get('database');
    $database->transactionManager()->addPostTransactionCallback(static function () use ($database, $node, $values): void {
      foreach (['node_field_data', 'node_field_revision'] as $table) {
        $database->update($table)->fields($values)->condition('nid', $node->id())->execute();
      }
      \Drupal::entityTypeManager()->getStorage('node')->resetCache([$node->id()]);
    });
  }

  /**
   * Publishes a page in place, without a new revision.
   */
  private function publish(NodeInterface $node): void {
    $node->setPublished()->setNewRevision(FALSE);
    $node->save();
  }

  /**
   * Unpublishes a page in place, without a new revision.
   */
  private function unpublish(NodeInterface $node): void {
    $node->setUnpublished()->setNewRevision(FALSE);
    $node->save();
  }

  /**
   * Reads the stored page.
   */
  private function stored(NodeInterface $node): NodeInterface {
    $storage = $this->container->get('entity_type.manager')->getStorage('node');
    $storage->resetCache([$node->id()]);
    $stored = $storage->load($node->id());
    $this->assertInstanceOf(NodeInterface::class, $stored);
    return $stored;
  }

  /**
   * Runs the queued shutdown callbacks and returns what they sent.
   *
   * @return array<int, array<string, mixed>>
   *   The payload of each request, with its webhook-id header.
   */
  private function sent(): array {
    $callbacks = &drupal_register_shutdown_function();
    foreach (array_splice($callbacks, $this->callbackCount) as $callback) {
      call_user_func_array($callback['callback'], $callback['arguments']);
    }
    $sent = [];
    foreach ($this->history as $entry) {
      $request = $entry['request'];
      $sent[] = json_decode((string) $request->getBody(), TRUE) + ['webhook-id' => $request->getHeaderLine('webhook-id')];
    }
    $this->history = [];
    return $sent;
  }

}

<?php

declare(strict_types=1);

namespace Drupal\Tests\cinatra\Kernel;

use Drupal\cinatra\ProtectedDraft\DrupalProtectedDraftStorage;
use Drupal\cinatra\ProtectedDraft\ProtectedDraftRefusal;
use Drupal\cinatra\ProtectedDraft\ProtectedDraftService;
use Drupal\cinatra_protected_draft_test\ProtectedDraftProbe;
use Drupal\Core\Database\Transaction;
use Drupal\Core\Database\Transaction\TransactionManagerBase;
use Drupal\Core\DependencyInjection\ContainerBuilder;
use Drupal\Core\Entity\ContentEntityStorageBase;
use Drupal\Core\Entity\EntityStorageBase;
use Drupal\field\Entity\FieldConfig;
use Drupal\field\Entity\FieldStorageConfig;
use Drupal\filter\Entity\FilterFormat;
use Drupal\KernelTests\KernelTestBase;
use Drupal\language\Entity\ConfigurableLanguage;
use Drupal\node\Entity\Node;
use Drupal\node\Entity\NodeType;
use Drupal\node\NodeStorageInterface;
use Drupal\Tests\content_moderation\Traits\ContentModerationTestTrait;
use Drupal\user\Entity\Role;
use Drupal\user\Entity\User;

/**
 * Exercises the real SQL writer, moderation hooks, account and field policies.
 *
 * @group cinatra
 */
final class ProtectedDraftStorageTest extends KernelTestBase {

  use ContentModerationTestTrait;
  use ImageFieldFixtureTrait;
  use TextWithSummaryModuleTrait;

  /**
   * {@inheritdoc}
   */
  protected static $modules = [
    'system', 'user', 'field', 'text', 'filter', 'node', 'language',
    'file', 'image', 'link', 'workflows', 'content_moderation', 'cinatra', 'cinatra_protected_draft_test',
  ];

  /**
   * Native fixture page.
   *
   * @var Node
   */
  private Node $page;
  /**
   * Native fixture editor.
   *
   * @var User
   */
  private User $editor;
  /**
   * Native fixture denied user.
   *
   * @var User
   */
  private User $deniedUser;
  /**
   * Protected revision service for the requested operation.
   *
   * @var ProtectedDraftService
   */
  private ProtectedDraftService $protectedDraft;
  /**
   * Native fixture protected storage.
   *
   * @var DrupalProtectedDraftStorage
   */
  private DrupalProtectedDraftStorage $protectedStorage;

  /**
   * {@inheritdoc}
   */
  public function register(ContainerBuilder $container) {
    parent::register($container);
    // Ordinary accounts below must exercise their actual role permissions.
    $container->setParameter('security.enable_super_user', FALSE);
  }

  /**
   * {@inheritdoc}
   */
  protected function setUp(): void {
    parent::setUp();
    $this->enableTextWithSummaryModule();
    $this->installConfig(['system', 'user', 'field', 'filter', 'node', 'content_moderation', 'cinatra']);
    $this->installSchema('node', ['node_access']);
    $this->installEntitySchema('user');
    $this->installEntitySchema('node');
    $this->installEntitySchema('content_moderation_state');
    ConfigurableLanguage::createFromLangcode('fr')->save();
    NodeType::create(['type' => 'page', 'name' => 'Page', 'new_revision' => TRUE])->save();
    // Drupal 10 adds the body field when the node type is created; newer
    // versions may leave its creation to the caller. Reuse the real field.
    $body_storage = FieldStorageConfig::loadByName('node', 'body') ?? FieldStorageConfig::create([
      'entity_type' => 'node', 'field_name' => 'body', 'type' => 'text_with_summary',
      'revisionable' => TRUE, 'translatable' => TRUE,
    ]);
    $body_storage->setTranslatable(TRUE)->save();
    $this->assertSame('text_with_summary', $body_storage->getType());
    $this->assertTrue($body_storage->isRevisionable());
    $body_field = FieldConfig::loadByName('node', 'page', 'body') ?? FieldConfig::create([
      'entity_type' => 'node', 'bundle' => 'page', 'field_name' => 'body',
      'label' => 'Body', 'translatable' => TRUE,
    ]);
    $body_field->setTranslatable(TRUE)->save();
    $this->assertTrue($body_field->isTranslatable());
    FieldStorageConfig::create([
      'entity_type' => 'node', 'field_name' => 'field_shared_note', 'type' => 'string',
      'revisionable' => TRUE, 'translatable' => FALSE,
    ])->save();
    FieldConfig::create([
      'entity_type' => 'node', 'bundle' => 'page', 'field_name' => 'field_shared_note',
      'label' => 'Shared note', 'translatable' => FALSE,
    ])->save();
    FieldStorageConfig::create([
      'entity_type' => 'node', 'field_name' => 'field_price', 'type' => 'decimal',
      'revisionable' => TRUE, 'translatable' => TRUE,
      'settings' => ['precision' => 10, 'scale' => 2],
    ])->save();
    FieldConfig::create([
      'entity_type' => 'node', 'bundle' => 'page', 'field_name' => 'field_price',
      'label' => 'Price', 'translatable' => TRUE,
    ])->save();
    $this->createImageField(['page']);
    $this->createClearableFields(['page']);
    $this->createNumberFields(['page']);
    $workflow = $this->createEditorialWorkflow();
    $this->addEntityTypeAndBundleToWorkflow($workflow, 'node', 'page');
    $role = Role::create(['id' => 'protected_editor', 'label' => 'Protected editor']);
    foreach ([
      'access content', 'edit any page content', 'edit any plain content', 'view all revisions',
      'view latest version', 'view own unpublished content',
      'use editorial transition create_new_draft', 'use editorial transition publish', 'use editorial transition archive',
      'use text format plain_text',
    ] as $permission) {
      $role->grantPermission($permission);
    }
    $role->save();
    $this->editor = User::create(['uid' => 2, 'name' => 'editor', 'status' => TRUE, 'roles' => [$role->id()]]);
    $this->editor->save();
    $this->deniedUser = User::create(['uid' => 3, 'name' => 'denied', 'status' => TRUE]);
    $this->deniedUser->save();
    $this->container->get('current_user')->setAccount($this->editor);
    $this->assertFalse($this->editor->hasPermission('bypass node access'));
    $this->assertFalse($this->editor->hasPermission('administer nodes'));
    FilterFormat::create([
      'format' => 'restricted',
      'name' => 'Restricted',
      'status' => TRUE,
      'weight' => 1,
      'filters' => [],
    ])->save();
    $this->page = Node::create([
      'type' => 'page', 'langcode' => 'en', 'uid' => $this->editor->id(),
      'title' => 'English live title', 'status' => TRUE, 'moderation_state' => 'published',
      'body' => [['value' => 'English live body', 'summary' => 'English summary', 'format' => 'plain_text']],
      'field_shared_note' => [['value' => 'Shared live note']],
    ]);
    // Core creates the state for the ACTIVE language of each real save.
    $this->page->save();
    $french = $this->page->addTranslation('fr', [
      'title' => 'French live title', 'status' => TRUE, 'moderation_state' => 'published',
      'body' => [['value' => 'French live body', 'summary' => 'French summary', 'format' => 'plain_text']],
    ]);
    $french->save();
    $this->nodeStorage()->resetCache([(int) $this->page->id()]);
    $this->page = $this->nodeStorage()->load($this->page->id());
    $this->assertStoredPublishedModerationLanguages();
    ProtectedDraftProbe::reset();
    $this->protectedDraft = $this->container->get('cinatra.protected_draft');
    $this->protectedStorage = $this->container->get('cinatra.protected_draft_storage');
    $this->assertRootFinished();
  }

  /**
   * {@inheritdoc}
   */
  protected function tearDown(): void {
    ProtectedDraftProbe::reset();
    parent::tearDown();
  }

  /**
   * Tests exact french draft keeps published translations and stored metadata.
   */
  public function testExactFrenchDraftKeepsPublishedTranslationsAndStoredMetadata(): void {
    $before = $this->snapshot();
    $preimage = $this->protectedDraft->prepare((int) $this->page->id(), 'fr', ['title', 'body']);
    $this->assertArrayNotHasKey('published_values', $preimage);
    $this->assertSame('fr', $preimage['language']);
    $this->assertRootFinished();
    $request = $this->request($preimage, [
      'title' => [['value' => 'French draft title']],
      'body' => [['value' => 'French draft body', 'summary' => 'Preserved summary', 'format' => 'plain_text']],
    ]);
    $stored = $this->protectedDraft->write($request);
    $this->assertRootFinished();
    $rid = $stored['revision_id'];
    $this->assertGreaterThan($before['default'], $rid);
    $this->assertSame($before['default'], $stored['default_revision_id']);
    $this->assertFalse($stored['is_default_revision']);
    $this->assertFalse($stored['is_published']);
    $this->assertSame('draft', $stored['moderation_state']);
    $this->assertSame($request['updates'], $stored['fields']);
    $exact = $this->protectedDraft->read((int) $this->page->id(), $rid, 'fr', ['title', 'body']);
    $this->assertSame($stored, $exact);
    $after = $this->snapshot();
    $this->assertSame($before['default'], $after['default']);
    $this->assertSame($before['published'], $after['published']);
    $this->assertSame($before['revisions'] + 1, $after['revisions']);
    $this->assertSame('English live title', $this->nodeStorage()->loadRevision($rid)->getTranslation('en')->label());
    $this->assertRootFinished();
  }

  /**
   * Tests custom moderation alias refuses before save.
   */
  public function testCustomModerationAliasRefusesBeforeSave(): void {
    FieldStorageConfig::create([
      'entity_type' => 'node',
      'field_name' => 'field_moderation_state',
      'type' => 'string',
    ])->save();
    FieldConfig::create([
      'entity_type' => 'node',
      'bundle' => 'page',
      'field_name' => 'field_moderation_state',
      'label' => 'Shadow state',
    ])->save();
    $preimage = $this->prepareTitle();
    $this->assertFalse($preimage['canonical_moderation_field']);
    $this->assertRefusedBeforeSave(fn() => $this->protectedDraft->write($this->titleRequest($preimage)), 'moderation field is ambiguous');
  }

  /**
   * Tests missing draft state refuses before save.
   */
  public function testMissingDraftStateRefusesBeforeSave(): void {
    $request = $this->titleRequest($this->prepareTitle());
    $request['draft_state'] = 'missing';
    $this->assertRefusedBeforeSave(fn() => $this->protectedDraft->write($request), 'requested draft state must be unpublished and non-default');
  }

  /**
   * Tests default like state refuses before save.
   */
  public function testDefaultLikeStateRefusesBeforeSave(): void {
    $request = $this->titleRequest($this->prepareTitle());
    $request['draft_state'] = 'archived';
    $this->assertRefusedBeforeSave(fn() => $this->protectedDraft->write($request), 'requested draft state must be unpublished and non-default');
  }

  /**
   * Tests pending draft refuses before another save.
   */
  public function testPendingDraftRefusesBeforeAnotherSave(): void {
    $this->protectedDraft->write($this->titleRequest($this->prepareTitle()));
    $preimage = $this->prepareTitle();
    $this->assertNotSame($preimage['default_revision_id'], $preimage['latest_revision_id']);
    $this->assertRefusedBeforeSave(fn() => $this->protectedDraft->write($this->titleRequest($preimage)), 'draft already waits for review');
  }

  /**
   * A draft is never saved with a value the person did not review.
   */
  public function testSaveHookReplacingRequestedValueRollsBack(): void {
    $this->assertSaveHookRollsBack('replace_title', ['title' => [['value' => 'Draft title']]], 'The stored value differs from the reviewed value');
  }

  /**
   * A decimal sent with leading zeroes is the stored decimal, not a mismatch.
   *
   * Drupal stores "01.50" in a scale 2 column as 1.50: one number, so the
   * draft is kept instead of rolled back.
   */
  public function testDecimalWithLeadingZeroesIsNotRolledBack(): void {
    $nid = (int) $this->page->id();
    $preimage = $this->protectedDraft->prepare($nid, 'en', ['field_price']);
    $stored = $this->protectedDraft->write($this->request($preimage, ['field_price' => [['value' => '01.50']]]));
    $this->assertEquals(1.5, (float) $stored['fields']['field_price'][0]['value']);
    $draft = $this->nodeStorage()->loadRevision($stored['revision_id']);
    $this->assertEquals(1.5, (float) $draft->get('field_price')->value);
    $this->assertRootFinished();
  }

  /**
   * An image given as a file and alt text is stored with the derived size.
   *
   * The field computes width and height during the save. The reviewed value is
   * what the field itself stores for the request, so the draft is kept.
   */
  public function testImageWithoutDimensionsIsNotRolledBack(): void {
    $file = $this->createImageFile('reviewed.png', 3, 2);
    $nid = (int) $this->page->id();
    $preimage = $this->protectedDraft->prepare($nid, 'en', ['field_image']);
    $stored = $this->protectedDraft->write($this->request($preimage, [
      'field_image' => [['target_id' => $file->id(), 'alt' => 'A reviewed alt']],
    ]));
    $draft = $this->nodeStorage()->loadRevision($stored['revision_id'])->getTranslation('en');
    $this->assertEquals($file->id(), $draft->get('field_image')->target_id);
    $this->assertSame('A reviewed alt', $draft->get('field_image')->alt);
    $this->assertEquals(3, $draft->get('field_image')->width);
    $this->assertEquals(2, $draft->get('field_image')->height);
    $this->assertRootFinished();
  }

  /**
   * A save hook swapping the image file for another valid one rolls back.
   */
  public function testSaveHookSwappingImageTargetRollsBack(): void {
    $reviewed = $this->createImageFile('reviewed.png', 3, 2);
    $other = $this->createImageFile('other.png', 5, 4);
    ProtectedDraftProbe::$swapFile = (int) $other->id();
    $this->assertSaveHookRollsBack('swap_image', [
      'field_image' => [['target_id' => $reviewed->id(), 'alt' => 'A reviewed alt']],
    ], 'The stored value differs from the reviewed value');
  }

  /**
   * A save hook moving the French moderation state rolls back.
   *
   * The new state has the same publication flags as the old one, so only
   * the moderation state records show the change.
   */
  public function testSaveHookMovingOtherModerationStateRollsBack(): void {
    $workflow = $this->container->get('entity_type.manager')->getStorage('workflow')->load('editorial');
    $type = $workflow->getTypePlugin();
    $type->addState('featured', 'Featured');
    $configuration = $type->getConfiguration();
    $configuration['states']['featured']['published'] = TRUE;
    $configuration['states']['featured']['default_revision'] = TRUE;
    $type->setConfiguration($configuration);
    $workflow->save();
    $this->assertSaveHookRollsBack('other_moderation', ['title' => [['value' => 'Draft title']]], 'The stored draft changed an unrequested field or another translation');
  }

  /**
   * A draft's field save logic runs once per write, and not when refused.
   */
  public function testDraftFieldSaveLogicRunsOncePerWrite(): void {
    $this->createCountingField('page');
    $nid = (int) $this->page->id();
    // A draft that validation refuses runs it not at all.
    $updates = [
      'field_counted' => [['value' => 'Never saved']],
      'title' => [['value' => str_repeat('x', 300)]],
    ];
    $preimage = $this->protectedDraft->prepare($nid, 'en', array_keys($updates));
    ProtectedDraftProbe::$fieldPreSaves = 0;
    try {
      $this->protectedDraft->write($this->request($preimage, $updates));
      $this->fail('An invalid title must refuse.');
    }
    catch (ProtectedDraftRefusal $expected) {
      $this->assertStringContainsString('The draft field values are invalid', $expected->getMessage());
    }
    $this->assertSame(0, ProtectedDraftProbe::$fieldPreSaves, 'A refused draft runs no field save logic.');
    $this->assertRootFinished();
    // One stored draft runs it once.
    $updates = ['field_counted' => [['value' => 'Counted once']]];
    $preimage = $this->protectedDraft->prepare($nid, 'en', array_keys($updates));
    ProtectedDraftProbe::$fieldPreSaves = 0;
    $stored = $this->protectedDraft->write($this->request($preimage, $updates));
    $this->assertSame(1, ProtectedDraftProbe::$fieldPreSaves, 'One write runs the field save logic once.');
    $this->assertSame('Counted once', $this->nodeStorage()->loadRevision($stored['revision_id'])->get('field_counted')->value);
    $this->assertRootFinished();
  }

  /**
   * A text field given with a format, without a summary, is stored as sent.
   */
  public function testTextWithFormatIsStoredAsSent(): void {
    $nid = (int) $this->page->id();
    $preimage = $this->protectedDraft->prepare($nid, 'en', ['body']);
    $stored = $this->protectedDraft->write($this->request($preimage, [
      'body' => [['value' => 'Reviewed body', 'format' => 'plain_text']],
    ]));
    $draft = $this->nodeStorage()->loadRevision($stored['revision_id'])->getTranslation('en');
    $this->assertSame('Reviewed body', $draft->get('body')->value);
    $this->assertSame('plain_text', $draft->get('body')->format);
    $this->assertRootFinished();
  }

  /**
   * Every clear of a formatted text, link or reference field is stored empty.
   *
   * An item the field treats as empty is dropped before any check reads it, so
   * a clear needs no text format and is not examined as a value.
   */
  public function testClearOfFormattedTextLinkAndReferenceIsStored(): void {
    foreach ($this->clearCases() as $field => $case) {
      foreach ($case['clears'] as $form => $clear) {
        // One pending draft per page: each clear gets its own page.
        $page = Node::create([
          'type' => 'page', 'langcode' => 'en', 'uid' => $this->editor->id(),
          'title' => 'Clear page', 'status' => TRUE, 'moderation_state' => 'published',
        ]);
        $page->set($field, $case['initial']);
        $page->save();
        $nid = (int) $page->id();
        $preimage = $this->protectedDraft->prepare($nid, 'en', [$field]);
        $this->assertNotSame([], $preimage['fields'][$field], "$field starts filled");
        $stored = $this->protectedDraft->write($this->request($preimage, [$field => $clear]));
        $this->assertSame([], $stored['fields'][$field], "$field, $form");
        $draft = $this->nodeStorage()->loadRevision($stored['revision_id'])->getTranslation('en');
        $this->assertTrue($draft->get($field)->isEmpty(), "$field, $form is stored empty");
        $this->assertRootFinished();
      }
    }
  }

  /**
   * A number the field cannot store exactly is refused before the save.
   */
  public function testNumbersTheFieldCannotStoreExactlyRefuseBeforeTheSave(): void {
    $nid = (int) $this->page->id();
    foreach (array_values($this->inexactNumbers()) as [$field, $value]) {
      $preimage = $this->protectedDraft->prepare($nid, 'en', [$field]);
      $this->assertRefusedBeforeSave(fn() => $this->protectedDraft->write($this->request($preimage, [
        $field => [['value' => $value]],
      ])), 'cannot be stored exactly by its field');
    }
  }

  /**
   * Numbers a field stores exactly are kept as sent, spelling aside.
   */
  public function testNumbersTheFieldStoresExactlyAreKept(): void {
    foreach ($this->exactNumbers() as $name => [$field, $value, $stored]) {
      $page = Node::create([
        'type' => 'page', 'langcode' => 'en', 'uid' => $this->editor->id(),
        'title' => 'Number page', 'status' => TRUE, 'moderation_state' => 'published',
      ]);
      $page->save();
      $nid = (int) $page->id();
      $preimage = $this->protectedDraft->prepare($nid, 'en', [$field]);
      $result = $this->protectedDraft->write($this->request($preimage, [$field => [['value' => $value]]]));
      $draft = $this->nodeStorage()->loadRevision($result['revision_id'])->getTranslation('en');
      $this->assertEquals($stored, $draft->get($field)->value, $name);
      $this->assertRootFinished();
    }
  }

  /**
   * A clear sent as an empty list is reviewed as empty and stored empty.
   */
  public function testClearByEmptyListIsStored(): void {
    $this->assertClearIsStored([]);
  }

  /**
   * A clear sent as an item with an empty value ends in the same state.
   */
  public function testClearByEmptyItemIsStored(): void {
    $this->assertClearIsStored([['value' => '']]);
  }

  /**
   * A save hook putting a value back into a cleared field rolls back.
   */
  public function testSaveHookRefillingClearedFieldRollsBack(): void {
    $this->assertSaveHookRollsBack('refill_cleared', ['field_shared_note' => []], 'The stored value differs from the reviewed value');
  }

  /**
   * Writes a draft that clears the shared note and checks it is stored empty.
   */
  private function assertClearIsStored(array $clear): void {
    $nid = (int) $this->page->id();
    $preimage = $this->protectedDraft->prepare($nid, 'en', ['field_shared_note']);
    $this->assertSame([['value' => 'Shared live note']], $preimage['fields']['field_shared_note']);
    $stored = $this->protectedDraft->write($this->request($preimage, ['field_shared_note' => $clear]));
    $this->assertSame([], $stored['fields']['field_shared_note']);
    $draft = $this->nodeStorage()->loadRevision($stored['revision_id']);
    $this->assertTrue($draft->get('field_shared_note')->isEmpty());
    $this->assertTrue($draft->getTranslation('fr')->get('field_shared_note')->isEmpty());
    $this->assertSame([['value' => 'Shared live note']], $this->snapshot()['published']['en']['field_shared_note']);
    $this->assertRootFinished();
  }

  /**
   * The draft sets moderation_state, so its field edit access must allow it.
   */
  public function testDeniedModerationStateEditRefusesBeforeSave(): void {
    $this->assertRefusedBeforeSave(fn() => $this->protectedDraft->write($this->titleRequest($this->prepareTitle())), 'Changing the workflow state of this page is not permitted', NULL, 'moderation_state');
  }

  /**
   * The binding names its translation, also when the translations look alike.
   *
   * The French translation of the fixture page shares the English changed
   * time; an English binding sent for French must not write French.
   */
  public function testBindingOfOneTranslationCannotWriteAnother(): void {
    $this->assertSame($this->page->getTranslation('en')->getChangedTime(), $this->page->getTranslation('fr')->getChangedTime());
    $request = $this->titleRequest($this->prepareTitle());
    $request['language'] = 'fr';
    $this->assertRefusedBeforeSave(fn() => $this->protectedDraft->write($request), 'The live page values changed');
  }

  /**
   * A shared field change moves the French timestamp, as core does; kept.
   *
   * Core marks every translation affected and moves its timestamp when an
   * untranslatable field changes, so that movement is not a hook's.
   */
  public function testSharedFieldWriteMovesOtherTranslationTimestampAsCoreDoes(): void {
    $nid = (int) $this->page->id();
    $old = (int) $this->page->getTranslation('fr')->getChangedTime() - 100;
    $this->page->getTranslation('fr')->setChangedTime($old);
    $this->page->save();
    $this->nodeStorage()->resetCache([$nid]);
    $this->assertSame($old, (int) $this->nodeStorage()->load($nid)->getTranslation('fr')->getChangedTime());
    $preimage = $this->protectedDraft->prepare($nid, 'en', ['field_shared_note']);
    $stored = $this->protectedDraft->write($this->request($preimage, [
      'field_shared_note' => [['value' => 'A new shared note']],
    ]));
    $draft = $this->nodeStorage()->loadRevision($stored['revision_id']);
    // Exactly what core sets: the request time and the affected flag.
    $this->assertSame((int) $this->container->get('datetime.time')->getRequestTime(), (int) $draft->getTranslation('fr')->getChangedTime());
    $this->assertTrue((bool) $draft->getTranslation('fr')->isRevisionTranslationAffected());
    $this->assertRootFinished();
  }

  /**
   * A shared field write: a hook moving the French timestamp elsewhere fails.
   *
   * Core moves it to the request time; any other value is the hook's.
   */
  public function testSharedFieldWriteRollsBackWhenHookMovesOtherTimestampElsewhere(): void {
    $this->assertSaveHookRollsBack('other_changed', ['field_shared_note' => [['value' => 'A new shared note']]], 'The stored draft changed an unrequested field or another translation');
  }

  /**
   * A shared field write: a hook clearing the French affected flag fails.
   *
   * Core marks the French translation affected; a cleared flag is the hook's.
   */
  public function testSharedFieldWriteRollsBackWhenHookClearsOtherAffectedFlag(): void {
    $this->assertSaveHookRollsBack('other_unaffected', ['field_shared_note' => [['value' => 'A new shared note']]], 'The stored draft changed an unrequested field or another translation');
  }

  /**
   * Shared fields that affect only the default translation leave French alone.
   *
   * Core then neither moves the French timestamp nor marks French affected,
   * so the write is kept with French unchanged, and a hook moving French's
   * timestamp to the request time rolls back.
   */
  public function testSharedFieldAffectingOnlyDefaultTranslationKeepsOtherBookkeeping(): void {
    $nid = (int) $this->page->id();
    $old = (int) $this->page->getTranslation('fr')->getChangedTime() - 100;
    $this->page->getTranslation('fr')->setChangedTime($old);
    $this->page->save();
    $updates = ['field_shared_note' => [['value' => 'A new shared note']]];
    $preimage = $this->protectedDraft->prepare($nid, 'en', array_keys($updates));
    $before = $this->snapshot();
    ProtectedDraftProbe::arm($nid, 'other_changed_to_request_time');
    $this->defaultTranslationAffectedOnly();
    try {
      $this->protectedDraft->write($this->request($preimage, $updates));
      $this->fail('A hook moving the French timestamp must refuse.');
    }
    catch (ProtectedDraftRefusal $expected) {
      $this->assertStringContainsString('The stored draft changed an unrequested field or another translation', $expected->getMessage());
      $this->assertNotNull(ProtectedDraftProbe::$storedRevision, 'The real SQL save must precede rollback.');
    }
    $this->assertSame($before, $this->snapshot());
    $this->assertRootFinished();
    ProtectedDraftProbe::reset();
    $this->defaultTranslationAffectedOnly();
    $preimage = $this->protectedDraft->prepare($nid, 'en', array_keys($updates));
    $stored = $this->protectedDraft->write($this->request($preimage, $updates));
    $draft = $this->nodeStorage()->loadRevision($stored['revision_id']);
    $this->assertSame($old, (int) $draft->getTranslation('fr')->getChangedTime());
    $this->assertFalse((bool) $draft->getTranslation('fr')->isRevisionTranslationAffected());
    $this->assertRootFinished();
  }

  /**
   * Adds the counting test field to a bundle; its save logic is counted.
   */
  private function createCountingField(string $bundle): void {
    FieldStorageConfig::create([
      'entity_type' => 'node',
      'field_name' => 'field_counted',
      'type' => 'cinatra_test_counting_string',
      'revisionable' => TRUE,
      'translatable' => TRUE,
    ])->save();
    FieldConfig::create([
      'entity_type' => 'node',
      'bundle' => $bundle,
      'field_name' => 'field_counted',
      'label' => 'Counted',
      'translatable' => TRUE,
    ])->save();
  }

  /**
   * Makes untranslatable page fields affect only the default translation.
   */
  private function defaultTranslationAffectedOnly(): void {
    ProtectedDraftProbe::$defaultTranslationAffectedOnly = TRUE;
    $this->container->get('entity_type.bundle.info')->clearCachedBundles();
    $this->assertTrue($this->nodeStorage()->load((int) $this->page->id())->isDefaultTranslationAffectedOnly());
  }

  /**
   * A hook moving the French timestamp while English is written rolls back.
   *
   * The timestamp is per translation: only the edited translation's may move.
   */
  public function testSaveHookChangingOtherTranslationTimestampRollsBack(): void {
    $this->assertSaveHookRollsBack('other_changed', ['title' => [['value' => 'Draft title']]], 'The stored draft changed an unrequested field or another translation');
  }

  /**
   * A save hook marking the French translation affected rolls back as well.
   */
  public function testSaveHookMarkingOtherTranslationAffectedRollsBack(): void {
    $this->assertSaveHookRollsBack('other_affected', ['title' => [['value' => 'Draft title']]], 'The stored draft changed an unrequested field or another translation');
  }

  /**
   * Tests unmoderated node refuses before save.
   */
  public function testUnmoderatedNodeRefusesBeforeSave(): void {
    NodeType::create(['type' => 'plain', 'name' => 'Plain'])->save();
    $node = Node::create([
      'type' => 'plain',
      'langcode' => 'en',
      'uid' => $this->editor->id(),
      'title' => 'Unmoderated live page',
      'status' => TRUE,
    ]);
    $node->save();
    $preimage = $this->protectedDraft->prepare((int) $node->id(), 'en', ['title']);
    $this->assertFalse($preimage['moderated']);
    $this->assertRefusedBeforeSave(fn() => $this->protectedDraft->write($this->titleRequest($preimage)), 'This page is not moderated', (int) $node->id());
  }

  /**
   * Tests denied published read refuses before save.
   */
  public function testDeniedPublishedReadRefusesBeforeSave(): void {
    $this->container->get('current_user')->setAccount($this->deniedUser);
    $this->assertFalse($this->deniedUser->hasPermission('access content'));
    $this->assertRefusedBeforeSave(fn() => $this->prepareTitle(), 'page preimage is not readable');
  }

  /**
   * Tests the preimage reports every translation language of the node.
   *
   * A caller that only knows a candidate language (for example the computed
   * path item, which names the default translation when the path field is
   * untranslatable) binds it to this list before it writes.
   */
  public function testPreimageReportsEveryTranslationLanguage(): void {
    $preimage = $this->protectedDraft->prepare((int) $this->page->id(), 'en', ['title']);
    $this->assertArrayHasKey('translation_languages', $preimage);
    $this->assertSame(['en', 'fr'], $preimage['translation_languages']);
    $single = Node::create([
      'type' => 'page', 'langcode' => 'en', 'uid' => $this->editor->id(),
      'title' => 'English only page', 'status' => TRUE, 'moderation_state' => 'published',
    ]);
    $single->save();
    $preimage = $this->protectedDraft->prepare((int) $single->id(), 'en', ['title']);
    $this->assertArrayHasKey('translation_languages', $preimage);
    $this->assertSame(['en'], $preimage['translation_languages']);
  }

  /**
   * Tests an omitted language reads the original translation and reports it.
   *
   * A caller that does not yet know the page language (for example a generic
   * node read) omits it. The reader binds the untranslated (original) language
   * of the stored default revision, not the site default language, and runs
   * the same view and field checks as an exact-language read.
   */
  public function testOmittedLanguageReadsTheOriginalTranslation(): void {
    $preimage = $this->protectedDraft->prepare((int) $this->page->id(), NULL, ['title']);
    $this->assertSame('en', $preimage['language']);
    $this->assertSame('English live title', $preimage['fields']['title'][0]['value']);
    $french = Node::create([
      'type' => 'page', 'langcode' => 'fr', 'uid' => $this->editor->id(),
      'title' => 'French original title', 'status' => TRUE, 'moderation_state' => 'published',
    ]);
    $french->save();
    $french->addTranslation('en', [
      'title' => 'English translated title', 'status' => TRUE, 'moderation_state' => 'published',
    ])->save();
    $preimage = $this->protectedDraft->prepare((int) $french->id(), NULL, ['title']);
    $this->assertSame('fr', $preimage['language']);
    $this->assertSame('French original title', $preimage['fields']['title'][0]['value']);
    $this->assertSame(['en', 'fr'], $preimage['translation_languages']);
    $this->container->get('current_user')->setAccount($this->deniedUser);
    try {
      $this->protectedDraft->prepare((int) $this->page->id(), NULL, ['title']);
      $this->fail('An omitted language bypassed the view check.');
    }
    catch (ProtectedDraftRefusal $e) {
      $this->assertStringContainsString('not readable', $e->getMessage());
    }
    $this->assertRootFinished();
  }

  /**
   * Tests the translation languages are sorted, not in core's list order.
   *
   * Core lists a node's translations in language weight order. With French
   * weighted first, only an explicit sort yields the lexical list.
   */
  public function testPreimageSortsTranslationLanguages(): void {
    ConfigurableLanguage::load('fr')->setWeight(-10)->save();
    $this->container->get('language_manager')->reset();
    $this->nodeStorage()->resetCache([(int) $this->page->id()]);
    $page = $this->nodeStorage()->load($this->page->id());
    $this->assertSame(['fr', 'en'], array_map('strval', array_keys($page->getTranslationLanguages())), 'Core must list French first for this test to be causal.');
    $preimage = $this->prepareTitle();
    $this->assertSame(['en', 'fr'], $preimage['translation_languages'] ?? NULL);
  }

  /**
   * Tests the translation languages are omitted when one is not viewable.
   *
   * An account that may view the published English translation but not the
   * unpublished French one must not learn that French exists. A list without
   * French would make the page look single-language to a caller that binds a
   * path-only language, so the preimage reports no list at all. The owner, who
   * may view its own unpublished translation, still gets the complete list.
   */
  public function testPreimageOmitsTranslationLanguagesWhenOneIsNotViewable(): void {
    NodeType::create(['type' => 'plain', 'name' => 'Plain'])->save();
    $node = Node::create([
      'type' => 'plain', 'langcode' => 'en', 'uid' => $this->editor->id(),
      'title' => 'Published English page', 'status' => TRUE,
    ]);
    $node->save();
    $node->addTranslation('fr', [
      'title' => 'Unpublished French page', 'uid' => $this->editor->id(), 'status' => FALSE,
    ])->save();
    $nid = (int) $node->id();
    $preimage = $this->protectedDraft->prepare($nid, 'en', ['title']);
    $this->assertSame(['en', 'fr'], $preimage['translation_languages'] ?? NULL, 'The owner may view every translation.');
    $role = Role::create(['id' => 'page_viewer', 'label' => 'Page viewer']);
    $role->grantPermission('access content');
    $role->save();
    $viewer = User::create(['uid' => 4, 'name' => 'viewer', 'status' => TRUE, 'roles' => [$role->id()]]);
    $viewer->save();
    $this->nodeStorage()->resetCache([$nid]);
    $node = $this->nodeStorage()->load($nid);
    $this->container->get('entity_type.manager')->getAccessControlHandler('node')->resetCache();
    $this->assertTrue($node->getTranslation('en')->access('view', $viewer));
    $this->assertFalse($node->getTranslation('fr')->access('view', $viewer));
    $this->container->get('current_user')->setAccount($viewer);
    $preimage = $this->protectedDraft->prepare($nid, 'en', ['title']);
    $this->assertSame('en', $preimage['language']);
    $this->assertArrayNotHasKey('translation_languages', $preimage);
  }

  /**
   * Tests unavailable translation refuses before save.
   */
  public function testUnavailableTranslationRefusesBeforeSave(): void {
    $this->assertRefusedBeforeSave(fn() => $this->protectedDraft->prepare((int) $this->page->id(), 'de', [
      'title',
    ]), 'exact page translation is not available');
  }

  /**
   * Tests changed workflow token refuses before save.
   */
  public function testChangedWorkflowTokenRefusesBeforeSave(): void {
    $request = $this->titleRequest($this->prepareTitle());
    $this->container->get('config.factory')->getEditable('workflows.workflow.editorial')
      ->set('type_settings.states.draft.label', 'Changed draft label')->save();
    $this->assertRefusedBeforeSave(fn() => $this->protectedDraft->write($request), 'workflow configuration changed');
  }

  /**
   * Tests a last-installed snapshot without config dependencies still works.
   *
   * The field storage listener stores the installed definition before
   * ConfigEntityBase::preSave() calculates dependencies. A later request
   * unserializes that snapshot for the node storage handler, so its
   * dependencies are empty while the active configuration keeps them.
   */
  public function testInstalledSnapshotWithoutConfigDependenciesReadsAndWrites(): void {
    $this->replaceInstalledStorage('body', static function (FieldStorageConfig $installed): void {
      $installed->set('dependencies', []);
    });
    $raw = $this->container->get('config.storage')->read('field.storage.node.body');
    $this->assertNotEmpty($raw['dependencies']['module'] ?? [], 'The active configuration keeps the calculated dependencies.');
    $preimage = $this->prepareTitle();
    $this->assertSame('en', $preimage['language']);
    $stored = $this->protectedDraft->write($this->titleRequest($preimage));
    $this->assertSame('draft', $stored['moderation_state']);
    $this->assertFalse($stored['is_default_revision']);
    $this->assertRootFinished();
  }

  /**
   * Tests a schema-relevant installed difference still refuses.
   */
  public function testInstalledSnapshotSchemaDifferenceRefusesBeforeSave(): void {
    $this->assertInstalledChangeRefuses('body', static fn(FieldStorageConfig $installed) => $installed->setCardinality(3));
    $this->assertInstalledChangeRefuses('field_shared_note', static fn(FieldStorageConfig $installed) => $installed->setSetting('max_length', 64));
    $this->assertInstalledChangeRefuses('field_shared_note', static fn(FieldStorageConfig $installed) => $installed->setIndexes(['value' => ['value']]));
    $this->assertInstalledChangeRefuses('field_shared_note', static fn(FieldStorageConfig $installed) => $installed->setTranslatable(TRUE));
  }

  /**
   * Tests changed other translation preimage refuses before save.
   */
  public function testChangedOtherTranslationPreimageRefusesBeforeSave(): void {
    $request = $this->titleRequest($this->prepareTitle());
    $database = $this->container->get('database');
    $database->update('node_field_data')->fields(['title' => 'Concurrent French live change'])
      ->condition('nid', $this->page->id())->condition('langcode', 'fr')->execute();
    $database->update('node_field_revision')->fields(['title' => 'Concurrent French live change'])
      ->condition('nid', $this->page->id())->condition('vid', $request['expected_default_revision_id'])
      ->condition('langcode', 'fr')->execute();
    $this->assertRefusedBeforeSave(fn() => $this->protectedDraft->write($request), 'live page values changed');
  }

  /**
   * Tests denied field edit refuses before save.
   */
  public function testDeniedFieldEditRefusesBeforeSave(): void {
    ProtectedDraftProbe::$deniedField = 'body';
    $preimage = $this->protectedDraft->prepare((int) $this->page->id(), 'en', ['body']);
    $request = $this->request($preimage, [
      'body' => [
        [
          'value' => 'Draft body',
          'summary' => 'Summary',
          'format' => 'plain_text',
        ],
      ],
    ]);
    $this->assertRefusedBeforeSave(fn() => $this->protectedDraft->write($request), 'requested field cannot be edited', NULL, 'body');
  }

  /**
   * Tests denied proposed text format refuses before save.
   */
  public function testDeniedProposedTextFormatRefusesBeforeSave(): void {
    $preimage = $this->protectedDraft->prepare((int) $this->page->id(), 'en', ['body']);
    $request = $this->request($preimage, [
      'body' => [
        [
          'value' => 'Draft body',
          'summary' => 'Summary',
          'format' => 'restricted',
        ],
      ],
    ]);
    $this->assertRefusedBeforeSave(fn() => $this->protectedDraft->write($request), 'proposed text format is not permitted');
  }

  /**
   * Tests outer transaction is not accepted.
   */
  public function testOuterTransactionIsNotAccepted(): void {
    $before = $this->snapshot();
    $database = $this->container->get('database');
    $outer = $database->startTransaction();
    $outer_id = (new \ReflectionProperty(Transaction::class, 'id'))->getValue($outer);
    try {
      try {
        $this->prepareTitle();
        $this->fail('An existing root transaction must not be adopted.');
      }
      catch (ProtectedDraftRefusal $expected) {
        $this->assertStringContainsString('requires its own root transaction', $expected->getMessage());
        $this->assertTrue($database->inTransaction());
        $this->assertSame(1, $database->transactionManager()->stackDepth());
        $stack = (new \ReflectionProperty(TransactionManagerBase::class, 'stack'))->getValue($database->transactionManager());
        $this->assertArrayHasKey($outer_id, $stack);
        $this->assertSame($outer->name(), $stack[$outer_id]->name);
      }
    }
    finally {
      $outer->rollBack();
    }
    $this->assertSame($before, $this->snapshot());
    $this->assertRootFinished();
  }

  /**
   * Tests unrequested save hook mutation rolls back actual revision.
   */
  public function testUnrequestedSaveHookMutationRollsBackActualRevision(): void {
    $this->assertSaveHookRollsBack('unrequested_body', [
      'title' => [
        [
          'value' => 'Draft title',
        ],
      ],
    ], 'stored draft changed an unrequested field');
  }

  /**
   * Tests other translation save hook mutation rolls back actual revision.
   */
  public function testOtherTranslationSaveHookMutationRollsBackActualRevision(): void {
    $this->assertSaveHookRollsBack('other_translation', [
      'title' => [
        [
          'value' => 'Draft title',
        ],
      ],
    ], 'stored draft changed an unrequested field');
  }

  /**
   * Tests stored unauthorized text format rolls back actual revision.
   */
  public function testStoredUnauthorizedTextFormatRollsBackActualRevision(): void {
    $this->assertSaveHookRollsBack('restricted_format', [
      'body' => [
        [
          'value' => 'Draft body',
          'summary' => 'Summary',
          'format' => 'plain_text',
        ],
      ],
    ], 'proposed text format is not permitted');
  }

  /**
   * Tests stored update policy refusal rolls back actual revision.
   */
  public function testStoredUpdatePolicyRefusalRollsBackActualRevision(): void {
    $this->assertSaveHookRollsBack('deny_stored_update', [
      'title' => [
        [
          'value' => 'Draft title',
        ],
      ],
    ], 'proposed draft is not readable');
  }

  /**
   * Tests published default save hook mutation rolls back actual revision.
   */
  public function testPublishedDefaultSaveHookMutationRollsBackActualRevision(): void {
    $this->assertSaveHookRollsBack('published_default', [
      'title' => [
        [
          'value' => 'Draft title',
        ],
      ],
    ], 'stored result is not the requested unpublished non-default draft');
  }

  /**
   * Tests requested shared field changes in all draft translations only.
   */
  public function testRequestedSharedFieldChangesInAllDraftTranslationsOnly(): void {
    $nid = (int) $this->page->id();
    $definition = $this->page->getFieldDefinition('field_shared_note');
    $this->assertTrue($definition->getFieldStorageDefinition()->isRevisionable());
    $this->assertFalse($definition->isTranslatable(), 'The positive must exercise a real shared field, not a translatable core field.');
    $before = $this->snapshot();
    $preimage = $this->protectedDraft->prepare($nid, 'en', ['field_shared_note']);
    $this->assertContains('field_shared_note', $preimage['available_fields']);
    $stored = $this->protectedDraft->write($this->request($preimage, [
      'field_shared_note' => [
        [
          'value' => 'Shared draft note',
        ],
      ],
    ]));
    $this->assertSame('Shared draft note', $stored['fields']['field_shared_note'][0]['value']);
    $revision = $this->nodeStorage()->loadRevision($stored['revision_id']);
    foreach (['en', 'fr'] as $language) {
      $this->assertSame('Shared draft note', $revision->getTranslation($language)->get('field_shared_note')->value);
    }
    $after = $this->snapshot();
    $this->assertSame($before['default'], $after['default']);
    $this->assertSame($before['published'], $after['published']);
    $this->assertSame($before['revisions'] + 1, $after['revisions']);
    foreach (['en', 'fr'] as $language) {
      $this->assertSame('Shared live note', $this->nodeStorage()->load($nid)->getTranslation($language)->get('field_shared_note')->value);
    }
    $this->assertRootFinished();
  }

  /**
   * Tests rollback does not leave cached phantom revision.
   */
  public function testRollbackDoesNotLeaveCachedPhantomRevision(): void {
    $nid = (int) $this->page->id();
    $before = $this->snapshot();
    $rid = NULL;
    try {
      $this->protectedStorage->withLockedNode($nid, function () use ($nid, &$rid): array {
        $this->protectedStorage->readDefault($nid, 'en', ['title']);
        $rid = $this->protectedStorage->saveDraft($nid, 'en', 'draft', [
          'title' => [
            [
              'value' => 'Rolled-back cached title',
            ],
          ],
        ]);
        // Exercise ordinary loaders while both storage handlers are private.
        $this->assertSame('Rolled-back cached title', $this->nodeStorage()->loadRevision($rid)->label());
        throw new ProtectedDraftRefusal('Deliberate failure after an actual stored draft.');
      });
      $this->fail('The deliberate failure must roll back.');
    }
    catch (ProtectedDraftRefusal $expected) {
      $this->assertStringContainsString('Deliberate failure after an actual stored draft', $expected->getMessage());
      $this->assertNotNull($rid, 'The test must reach the actual save before refusing.');
    }
    $this->assertNull($this->nodeStorage()->loadRevision($rid), 'The public loader must not return a rolled-back revision from cache.');
    // snapshot() resets node/revision cache tags, so it must follow this read.
    $this->assertSame($before, $this->snapshot());
    $this->assertRootFinished();
  }

  /**
   * Tests modern revision cache oracle detects an unisolated loader.
   */
  public function testModernRevisionCacheOracleDetectsAnUnisolatedLoader(): void {
    $storage = $this->nodeStorage();
    if (!method_exists($storage, 'setPersistentRevisionCache')) {
      $this->markTestSkipped('This controlled oracle targets modern revision caching; minimum-core cache behavior needs its version-specific proof.');
    }
    $nid = (int) $this->page->id();
    $before = $this->snapshot();
    $cache_property = new \ReflectionProperty(ContentEntityStorageBase::class, 'cacheBackend');
    $shared_cache = $cache_property->getValue($storage);
    $rid = NULL;
    try {
      $this->protectedStorage->withLockedNode($nid, function () use ($nid, $cache_property, $shared_cache, &$rid): array {
        $this->protectedStorage->readDefault($nid, 'en', ['title']);
        $rid = $this->protectedStorage->saveDraft($nid, 'en', 'draft', [
          'title' => [
            [
              'value' => 'Deliberately leaked cache control',
            ],
          ],
        ]);
        $actual_storage = $this->nodeStorage();
        $private_cache = $cache_property->getValue($actual_storage);
        try {
          // Counterfactual: bypass only persistent-cache isolation for an
          // ordinary loader. The SQL writer and owned root remain real.
          $cache_property->setValue($actual_storage, $shared_cache);
          $memory_property = new \ReflectionProperty(EntityStorageBase::class, 'memoryCache');
          $memory_property->getValue($actual_storage)->invalidateTags(["node:$nid:revisions"]);
          $this->assertSame('Deliberately leaked cache control', $actual_storage->loadRevision($rid)->label());
          $cache_id = (new \ReflectionMethod($actual_storage, 'buildRevisionCacheId'))->invoke($actual_storage, $rid);
          $this->assertNotFalse($shared_cache->get($cache_id), 'The unsafe loader must really populate the shared persistent cache.');
        }
        finally {
          $cache_property->setValue($actual_storage, $private_cache);
        }
        throw new ProtectedDraftRefusal('Deliberate non-isolated cache control rollback.');
      });
      $this->fail('The control must roll back its SQL save.');
    }
    catch (ProtectedDraftRefusal $expected) {
      $this->assertStringContainsString('Deliberate non-isolated cache control rollback', $expected->getMessage());
      $this->assertNotNull($rid);
    }
    $database = $this->container->get('database');
    $this->assertFalse($database->select('node_revision', 'r')->fields('r', [
      'vid',
    ])->condition('vid', $rid)->execute()->fetchField());
    // Read BEFORE any reset: unlike the protected path, this unsafe control
    // must expose the phantom. Otherwise the absence oracle is not causal.
    $phantom = $this->nodeStorage()->loadRevision($rid);
    $this->assertNotNull($phantom, 'The controlled shared cache must expose the rolled-back revision.');
    $this->assertSame('Deliberately leaked cache control', $phantom->label());
    $this->assertSame($before, $this->snapshot());
    $this->assertNull($this->nodeStorage()->loadRevision($rid), 'The fixture cleanup must remove its deliberate phantom.');
    $this->assertRootFinished();
  }

  /**
   * Exercises prepare title.
   */
  private function prepareTitle(): array {
    return $this->protectedDraft->prepare((int) $this->page->id(), 'en', ['title']);
  }

  /**
   * Exercises title request.
   */
  private function titleRequest(array $preimage): array {
    return $this->request($preimage, ['title' => [['value' => 'Draft title']]]);
  }

  /**
   * Builds a complete request from the protected preimage and proposed updates.
   */
  private function request(array $preimage, array $updates): array {
    return [
      'nid' => $preimage['node_id'], 'language' => $preimage['language'], 'draft_state' => 'draft',
      'expected_default_revision_id' => $preimage['default_revision_id'],
      'expected_latest_revision_id' => $preimage['latest_revision_id'],
      'workflow_fingerprint' => $preimage['workflow_fingerprint'],
      'preimage_fingerprint' => $preimage['preimage_fingerprint'], 'updates' => $updates,
    ];
  }

  /**
   * Checks a named refusal before any save.
   *
   * Checks the named refusal, absence of save hooks and unchanged stored
   * revisions.
   */
  private function assertRefusedBeforeSave(callable $operation, string $message, ?int $nid = NULL, ?string $denied_field = NULL): void {
    $nid ??= (int) $this->page->id();
    $before = $this->snapshot($nid);
    ProtectedDraftProbe::arm($nid, 'observe');
    ProtectedDraftProbe::$deniedField = $denied_field;
    try {
      $operation();
      $this->fail('The protected operation must refuse.');
    }
    catch (ProtectedDraftRefusal $expected) {
      $this->assertStringContainsString($message, $expected->getMessage(), 'An unrelated refusal must not satisfy this named boundary.');
      $this->assertSame(0, ProtectedDraftProbe::$presaves, 'Refusal must precede an actual node save hook.');
    }
    $this->assertSame($before, $this->snapshot($nid));
    $this->assertRootFinished();
  }

  /**
   * Checks rollback after an actual save hook.
   *
   * Checks the named stored-value guard rolls back an actual save hook
   * mutation.
   */
  private function assertSaveHookRollsBack(string $mode, array $updates, string $message): void {
    $nid = (int) $this->page->id();
    $preimage = $this->protectedDraft->prepare($nid, 'en', array_keys($updates));
    $before = $this->snapshot();
    ProtectedDraftProbe::arm($nid, $mode);
    try {
      $this->protectedDraft->write($this->request($preimage, $updates));
      $this->fail('An unauthorized stored mutation must refuse.');
    }
    catch (ProtectedDraftRefusal $expected) {
      $this->assertStringContainsString($message, $expected->getMessage(), 'The named stored guard must cause this rollback.');
      $this->assertGreaterThan(0, ProtectedDraftProbe::$presaves, 'The real pre-save hook must run.');
      $this->assertNotNull(ProtectedDraftProbe::$storedRevision, 'The real SQL save must precede rollback.');
    }
    $this->assertNull($this->nodeStorage()->loadRevision(ProtectedDraftProbe::$storedRevision));
    // The ordinary rid read must happen before snapshot invalidates caches.
    $this->assertSame($before, $this->snapshot());
    $this->assertRootFinished();
  }

  /**
   * Reads SQL revision facts and fresh stored published translation values.
   */
  private function snapshot(?int $nid = NULL): array {
    $nid ??= (int) $this->page->id();
    $database = $this->container->get('database');
    $default = (int) $database->select('node', 'n')->fields('n', [
      'vid',
    ])->condition('nid', $nid)->execute()->fetchField();
    $revisions = (int) $database->select('node_revision', 'r')->condition('nid', $nid)->countQuery()->execute()->fetchField();
    $storage = $this->nodeStorage();
    $storage->resetCache([$nid]);
    $node = $storage->load($nid);
    $published = [];
    foreach ($node->getTranslationLanguages() as $language => $unused) {
      $translation = $node->getTranslation($language);
      $published[$language] = [
        'title' => $translation->get('title')->getValue(),
        'status' => $translation->get('status')->getValue(),
      ];
      if ($translation->hasField('body')) {
        $published[$language]['body'] = $translation->get('body')->getValue();
      }
      if ($translation->hasField('field_shared_note')) {
        $published[$language]['field_shared_note'] = $translation->get('field_shared_note')->getValue();
      }
    }
    ksort($published);
    return ['default' => $default, 'revisions' => $revisions, 'published' => $published];
  }

  /**
   * Replaces one last-installed node field storage definition.
   *
   * The protected lock rebuilds the node storage handler, which reads its
   * definitions from this repository. Kernel tests keep the repository in
   * memory, so the definition is cloned before it is changed. Returns the
   * original definitions for restoreInstalledStorage().
   */
  private function replaceInstalledStorage(string $field, callable $change): array {
    $repository = $this->container->get('entity.last_installed_schema.repository');
    $definitions = $repository->getLastInstalledFieldStorageDefinitions('node');
    $original = $definitions;
    $this->assertInstanceOf(FieldStorageConfig::class, $definitions[$field]);
    $installed = clone $definitions[$field];
    $change($installed);
    $definitions[$field] = $installed;
    $repository->setLastInstalledFieldStorageDefinitions('node', $definitions);
    return $original;
  }

  /**
   * Restores the last-installed node field storage definitions.
   */
  private function restoreInstalledStorage(array $original): void {
    $this->container->get('entity.last_installed_schema.repository')->setLastInstalledFieldStorageDefinitions('node', $original);
  }

  /**
   * Checks a changed last-installed field storage refuses before any save.
   *
   * Replaces one node field storage definition in the last-installed schema
   * repository, requires the named freshness refusal on prepare, and restores
   * the original definitions so the next difference starts from the same
   * state.
   */
  private function assertInstalledChangeRefuses(string $field, callable $change): void {
    $original = $this->replaceInstalledStorage($field, $change);
    try {
      $this->assertRefusedBeforeSave(fn() => $this->prepareTitle(), 'effective definitions differ from the locked configuration');
    }
    finally {
      $this->restoreInstalledStorage($original);
    }
  }

  /**
   * Returns the native node storage bound to the protected database.
   */
  private function nodeStorage(): NodeStorageInterface {
    return $this->container->get('entity_type.manager')->getStorage('node');
  }

  /**
   * Requires real language rows in one shared moderation revision, not echoes.
   */
  private function assertStoredPublishedModerationLanguages(): void {
    $storage = $this->container->get('entity_type.manager')->getStorage('content_moderation_state');
    $type = $storage->getEntityType();
    $mapping = $storage->getTableMapping();
    $revision_key = $type->getKey('revision');
    $query = $this->container->get('database')->select($type->getRevisionDataTable(), 'd');
    $query->innerJoin($type->getRevisionTable(), 'r', 'r.' . $revision_key . ' = d.' . $revision_key);
    foreach ([
      'content_entity_type_id' => ['value', 'node'],
      'content_entity_id' => ['value', (int) $this->page->id()],
      'content_entity_revision_id' => ['value', (int) $this->page->getRevisionId()],
      'workflow' => ['target_id', 'editorial'],
    ] as $field => [$property, $value]) {
      // Revisionable content fields live in the multilingual revision-data
      // table. The revision base table holds identifiers and metadata only.
      $this->assertContains($field, $mapping->getFieldNames($type->getRevisionDataTable()));
      $query->condition('d.' . $mapping->getColumnNames($field)[$property], $value);
    }
    $query->addField('d', $mapping->getColumnNames('langcode')['value'], 'stored_language');
    $query->addField('d', $mapping->getColumnNames('moderation_state')['value'], 'stored_state');
    $query->addField('r', $revision_key, 'moderation_revision');
    $query->orderBy('r.' . $revision_key, 'DESC');
    $languages = [];
    foreach ($query->execute()->fetchAll() as $row) {
      $languages[$row->stored_language] ??= [
        'state' => $row->stored_state,
        'revision' => (int) $row->moderation_revision,
      ];
    }
    ksort($languages);
    $this->assertSame([
      'en',
      'fr',
    ], array_keys($languages), 'Both active-language saves must create actual stored moderation translations.');
    $this->assertSame('published', $languages['en']['state']);
    $this->assertSame('published', $languages['fr']['state']);
    $this->assertSame($languages['en']['revision'], $languages['fr']['revision'], 'The node revision binding is shared; do not invent one CM revision per language.');
  }

  /**
   * Requires the database client and root transaction stack to be idle.
   */
  private function assertRootFinished(): void {
    $database = $this->container->get('database');
    $this->assertFalse($database->inTransaction());
    $this->assertFalse($database->getClientConnection()->inTransaction());
    $this->assertSame(0, $database->transactionManager()->stackDepth());
    if ($database->driver() === 'sqlite') {
      // Legacy PDO reports FALSE even inside Core's SQL-opened transaction.
      // BEGIN must actually succeed here; a nesting error fails this test.
      // DEFERRED acquires no writer lock for this empty absence check.
      $client = $database->getClientConnection();
      $this->assertNotFalse($client->exec('BEGIN DEFERRED TRANSACTION'));
      $this->assertNotFalse($client->exec('ROLLBACK'));
    }
  }

}

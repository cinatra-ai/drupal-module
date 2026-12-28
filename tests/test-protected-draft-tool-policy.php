<?php

// Multiple dependency doubles deliberately share this standalone harness.
// phpcs:disable Squiz.Classes.ClassFileName.NoMatch


declare(strict_types=1);

/**
 * Native wrapper-policy cases using dependency doubles, not Drupal/MCP proof.
 */

namespace Drupal\Core\Session {

  /**
   * Provides the native account interface dependency double.
   */
  interface AccountInterface {

    /**
     * Reports has permission.
     */
    public function hasPermission(string $permission): bool;

  }

}

namespace Drupal\Core\Access {

  /**
   * Provides the native access result interface dependency double.
   */
  interface AccessResultInterface {

    /**
     * Reports is allowed.
     */
    public function isAllowed(): bool;

  }

  /**
   * Provides the native access result dependency double.
   */
  final class AccessResult implements AccessResultInterface {

    public function __construct(private bool $allowed) {}

    /**
     * Exercises allowed.
     */
    public static function allowed(): self {
      return new self(TRUE);
    }

    /**
     * Exercises forbidden.
     */
    public static function forbidden(): self {
      return new self(FALSE);
    }

    /**
     * Exercises allowed if has permission.
     */
    public static function allowedIfHasPermission($account, string $permission): self {
      return new self($account->hasPermission($permission));
    }

    /**
     * Exercises and if.
     */
    public function andIf(self $other): self {
      return new self($this->allowed && $other->allowed);
    }

    /**
     * Reports is allowed.
     */
    public function isAllowed(): bool {
      return $this->allowed;
    }

  }
}

namespace Drupal\Core\StringTranslation {

  /**
   * Provides the native translatable markup dependency double.
   */
  final class TranslatableMarkup {

    public function __construct(public string $message, public array $arguments = []) {}

  }
}

namespace Drupal\mcp_tools\Service {

  /**
   * Provides the native access manager dependency double.
   */
  final class AccessManager {
    public const SCOPE_READ = 'read';
    public const SCOPE_WRITE = 'write';
    public const WRITE_KIND_CONTENT = 'content';

    public function __construct(
      public array $scopes = [
        'read',
        'write',
      ],
      public bool $readOnly = FALSE,
      public bool $contentWrite = TRUE,
    ) {}

    /**
     * Reports has scope.
     */
    public function hasScope(string $scope): bool {
      return in_array($scope, $this->scopes, TRUE);
    }

    /**
     * Reports is read only mode.
     */
    public function isReadOnlyMode(): bool {
      return $this->readOnly;
    }

    /**
     * Reports is write kind allowed.
     */
    public function isWriteKindAllowed(string $kind): bool {
      return $kind === self::WRITE_KIND_CONTENT && $this->contentWrite;
    }

  }

  /**
   * Provides the native mcp tool call context dependency double.
   */
  final class McpToolCallContext {
    /**
     * Number of tool-call context entries observed.
     *
     * @var int
     */
    public int $enters = 0;
    /**
     * Number of tool-call context exits observed.
     *
     * @var int
     */
    public int $leaves = 0;

    /**
     * Exercises enter.
     */
    public function enter(): void {
      $this->enters++;
    }

    /**
     * Exercises leave.
     */
    public function leave(): void {
      $this->leaves++;
    }

  }
}

namespace Drupal\tool {

  /**
   * Provides the native executable result dependency double.
   */
  final class ExecutableResult {

    public function __construct(public bool $ok, public $message, public array $data = []) {}

    /**
     * Exercises success.
     */
    public static function success($message, array $data): self {
      return new self(TRUE, $message, $data);
    }

    /**
     * Exercises failure.
     */
    public static function failure($message): self {
      return new self(FALSE, $message);
    }

  }
}

namespace Drupal\tool\Tool {

  use Symfony\Component\DependencyInjection\ContainerInterface;

  /**
   * Provides the native tool operation dependency double.
   */
  enum ToolOperation {
    case Read;
    case Write;
    case Unknown;
  }

  /**
   * Provides the native tool definition dependency double.
   */
  final class ToolDefinition {

    public function __construct(private ToolOperation $operation) {}

    /**
     * Reports get operation.
     */
    public function getOperation(): ToolOperation {
      return $this->operation;
    }

  }

  /**
   * Provides the native tool base dependency double.
   */
  abstract class ToolBase {
    /**
     * Native fixture current user.
     *
     * @var mixed
     */
    protected $currentUser;
    /**
     * Native fixture definition.
     *
     * @var mixed
     */
    protected $definition;

    /**
     * Reports get plugin definition.
     */
    public function getPluginDefinition() {
      return $this->definition;
    }

    /**
     * Creates the plugin without its constructor, like a container factory.
     */
    public static function create(ContainerInterface $container, array $configuration, $plugin_id, $plugin_definition) {
      $instance = (new \ReflectionClass(static::class))->newInstanceWithoutConstructor();
      $instance->definition = $plugin_definition;
      return $instance;
    }

  }
}

namespace Symfony\Component\DependencyInjection {

  /**
   * Provides the service container dependency double.
   */
  interface ContainerInterface {

    /**
     * Reports whether a service is defined.
     */
    public function has(string $id): bool;

    /**
     * Returns a service.
     */
    public function get(string $id): ?object;

  }

}

namespace Drupal\cinatra\ProtectedDraft {

  use Drupal\mcp_tools\Service\McpToolCallContext;

  /**
   * Provides the protected draft service dependency double.
   */
  final class ProtectedDraftService {

    /**
     * Recorded calls, each a method name and its request.
     *
     * @var array
     */
    public array $calls = [];

    /**
     * Whether each recorded call ran after enter() and before leave().
     *
     * @var bool[]
     */
    public array $insideContext = [];

    /**
     * Holds the tool-call context to observe, if any.
     */
    public function __construct(private readonly ?McpToolCallContext $context = NULL) {
    }

    /**
     * Records an unpublished write.
     */
    public function writeUnpublished(array $request): array {
      $this->calls[] = ['writeUnpublished', $request];
      $this->insideContext[] = $this->context?->enters === 1 && $this->context->leaves === 0;
      return ['revision_id' => 42];
    }

    /**
     * Records a publish step.
     */
    public function publishUnpublished(array $request): array {
      $this->calls[] = ['publishUnpublished', $request];
      $this->insideContext[] = $this->context?->enters === 1 && $this->context->leaves === 0;
      return ['revision_id' => 42];
    }

    /**
     * Records a published write.
     */
    public function writePublished(array $request): array {
      $this->calls[] = ['writePublished', $request];
      $this->insideContext[] = $this->context?->enters === 1 && $this->context->leaves === 0;
      return ['revision_id' => 42];
    }

  }

}

namespace Drupal\tool\TypedData {

  /**
   * Provides the tool input definition dependency double.
   */
  final class InputDefinition {

    public function __construct(
      public string $data_type = '',
      public mixed $label = NULL,
      public mixed $description = NULL,
      public bool $required = FALSE,
    ) {}

  }

}

namespace Drupal\Core\Plugin\Context {

  /**
   * Provides the context definition dependency double.
   */
  final class ContextDefinition {

    public function __construct(public string $data_type = '', public mixed $label = NULL) {}

  }

}

namespace Psr\Log {

  /**
   * Provides the PSR-3 logger interface dependency double.
   */
  interface LoggerInterface {

    /**
     * Records an emergency.
     */
    public function emergency(string|\Stringable $message, array $context = []): void;

    /**
     * Records an alert.
     */
    public function alert(string|\Stringable $message, array $context = []): void;

    /**
     * Records a critical condition.
     */
    public function critical(string|\Stringable $message, array $context = []): void;

    /**
     * Records an error.
     */
    public function error(string|\Stringable $message, array $context = []): void;

    /**
     * Records a warning.
     */
    public function warning(string|\Stringable $message, array $context = []): void;

    /**
     * Records a notice.
     */
    public function notice(string|\Stringable $message, array $context = []): void;

    /**
     * Records an informational message.
     */
    public function info(string|\Stringable $message, array $context = []): void;

    /**
     * Records a debug message.
     */
    public function debug(string|\Stringable $message, array $context = []): void;

    /**
     * Records a message at any level.
     */
    public function log($level, string|\Stringable $message, array $context = []): void;

  }

}

namespace {
  require_once dirname(__DIR__) . '/src/ProtectedDraft/ProtectedDraftRefusal.php';
  require_once dirname(__DIR__) . '/src/Tool/ProtectedDraftToolBase.php';
  use Drupal\cinatra\Tool\ProtectedDraftToolBase;
  use Drupal\Core\Session\AccountInterface;
  use Drupal\mcp_tools\Service\AccessManager;
  use Drupal\mcp_tools\Service\McpToolCallContext;
  use Drupal\tool\ExecutableResult;
  use Drupal\tool\Tool\ToolDefinition;
  use Drupal\tool\Tool\ToolOperation;
  use Drupal\cinatra\ProtectedDraft\ProtectedDraftService;
  use Psr\Log\LoggerInterface;
  use Symfony\Component\DependencyInjection\ContainerInterface;

  /**
   * Provides the native cinatra policy account dependency double.
   */
  final class CinatraPolicyAccount implements AccountInterface {

    public function __construct(private bool $permitted) {}

    /**
     * Reports has permission.
     */
    public function hasPermission(string $permission): bool {
      return $this->permitted && $permission === 'mcp_tools use content';
    }

  }

  /**
   * Implements every PSR-3 level except error(), which the tool alone uses.
   */
  abstract class CinatraPolicyLoggerBase implements LoggerInterface {

    /**
     * Records an emergency.
     */
    public function emergency(string|\Stringable $message, array $context = []): void {
      $this->log('emergency', $message, $context);
    }

    /**
     * Records an alert.
     */
    public function alert(string|\Stringable $message, array $context = []): void {
      $this->log('alert', $message, $context);
    }

    /**
     * Records a critical condition.
     */
    public function critical(string|\Stringable $message, array $context = []): void {
      $this->log('critical', $message, $context);
    }

    /**
     * Records a warning.
     */
    public function warning(string|\Stringable $message, array $context = []): void {
      $this->log('warning', $message, $context);
    }

    /**
     * Records a notice.
     */
    public function notice(string|\Stringable $message, array $context = []): void {
      $this->log('notice', $message, $context);
    }

    /**
     * Records an informational message.
     */
    public function info(string|\Stringable $message, array $context = []): void {
      $this->log('info', $message, $context);
    }

    /**
     * Records a debug message.
     */
    public function debug(string|\Stringable $message, array $context = []): void {
      $this->log('debug', $message, $context);
    }

    /**
     * Refuses every level the tool does not use.
     */
    public function log($level, string|\Stringable $message, array $context = []): void {
      throw new LogicException('The protected draft tool logged at an unexpected level.');
    }

  }

  /**
   * Records logger calls of the native policy tool.
   */
  final class CinatraPolicyLogger extends CinatraPolicyLoggerBase {

    /**
     * Recorded calls, each a message and its context.
     *
     * @var array
     */
    public array $records = [];

    /**
     * Records an error.
     */
    public function error(string|\Stringable $message, array $context = []): void {
      $this->records[] = [(string) $message, $context];
    }

  }

  /**
   * Provides a service container with fixed services.
   */
  final class CinatraPolicyContainer implements ContainerInterface {

    public function __construct(private array $services) {}

    /**
     * Reports whether a service is defined.
     */
    public function has(string $id): bool {
      return array_key_exists($id, $this->services);
    }

    /**
     * Returns a service.
     */
    public function get(string $id): ?object {
      if (!array_key_exists($id, $this->services)) {
        throw new LogicException('Unknown service requested.');
      }
      return $this->services[$id];
    }

  }

  /**
   * Provides a logger factory whose channel is fixed or whose get() throws.
   */
  final class CinatraPolicyLoggerFactory {

    /**
     * Channel names requested from this factory.
     *
     * @var string[]
     */
    public array $requested = [];

    public function __construct(private mixed $channel, private bool $throws = FALSE) {}

    /**
     * Returns the channel or throws like a broken factory.
     */
    public function get(string $channel): mixed {
      $this->requested[] = $channel;
      if ($this->throws) {
        throw new RuntimeException('logger factory down');
      }
      return $this->channel;
    }

  }

  /**
   * Provides the native cinatra native policy tool dependency double.
   */
  final class CinatraNativePolicyTool extends ProtectedDraftToolBase {
    /**
     * Number of protected operations executed by the native double.
     *
     * @var int
     */
    public int $operations = 0;

    public function __construct($definition, ?AccessManager $manager, public McpToolCallContext $context, bool $permission = TRUE, private bool $fail = FALSE, ?LoggerInterface $logger = NULL, private ?\Throwable $failure = NULL) {
      $this->protectedDraftLogger = $logger;
      $this->definition = $definition;
      $this->mcpAccess = $manager;
      $this->mcpContext = $context;
      $this->currentUser = new CinatraPolicyAccount($permission);
    }

    /**
     * Reports the log channel that create() acquired.
     */
    public function acquiredLogger(): ?LoggerInterface {
      return $this->protectedDraftLogger;
    }

    /**
     * Exercises execute native.
     */
    public function executeNative(): ExecutableResult {
      return $this->doExecute([]);
    }

    /**
     * Runs the requested protected revision operation.
     */
    protected function runProtectedOperation(array $values): array {
      $this->operations++;
      if ($this->failure !== NULL) {
        throw $this->failure;
      }
      if ($this->fail) {
        throw new RuntimeException('private database credential must not leak');
      }
      return ['revision_id' => 41];
    }

  }
  $cases = [];
  $denials = [
    'missing MCP integration' => [new ToolDefinition(ToolOperation::Write), NULL, TRUE],
    'missing READ on writer' => [new ToolDefinition(ToolOperation::Write), new AccessManager(['write']), TRUE],
    'missing WRITE on writer' => [new ToolDefinition(ToolOperation::Write), new AccessManager(['read']), TRUE],
    'read-only site' => [new ToolDefinition(ToolOperation::Write), new AccessManager(['read', 'write'], TRUE), TRUE],
    'content kind disabled' => [
      new ToolDefinition(ToolOperation::Write),
      new AccessManager([
        'read',
        'write',
      ], FALSE, FALSE),
      TRUE,
    ],
    'account category denied' => [new ToolDefinition(ToolOperation::Write), new AccessManager(), FALSE],
    'missing READ on reader' => [new ToolDefinition(ToolOperation::Read), new AccessManager(['write']), TRUE],
    'unknown operation metadata' => [new ToolDefinition(ToolOperation::Unknown), new AccessManager(), TRUE],
    'missing definition metadata' => [NULL, new AccessManager(), TRUE],
  ];
  foreach ($denials as $name => [$definition, $manager, $permission]) {
    $cases[$name] = static function () use ($definition, $manager, $permission): void {
      $context = new McpToolCallContext();
      $tool = new CinatraNativePolicyTool($definition, $manager, $context, $permission);
      if ($tool->access() || $tool->executeNative()->ok || $tool->operations !== 0 || $context->enters !== 0) {
        throw new RuntimeException('Denied wrapper reached content operation or context.');
      }
    };
  }
  $cases['READ works without WRITE in read-only mode'] = static function (): void {
    $context = new McpToolCallContext();
    $tool = new CinatraNativePolicyTool(new ToolDefinition(ToolOperation::Read), new AccessManager([
      'read',
    ], TRUE, FALSE), $context);
    $result = $tool->executeNative();
    if (!$result->ok || $tool->operations !== 1 || $context->enters !== 1 || $context->leaves !== 1 || $result->data['contract'] !== ProtectedDraftToolBase::CONTRACT) {
      throw new RuntimeException('Read policy or balanced context failed.');
    }
  };
  $cases['authorized WRITE keeps both scopes and balanced context'] = static function (): void {
    $context = new McpToolCallContext();
    $tool = new CinatraNativePolicyTool(new ToolDefinition(ToolOperation::Write), new AccessManager(), $context);
    if (!$tool->executeNative()->ok || $tool->operations !== 1 || $context->leaves !== 1) {
      throw new RuntimeException('Write policy failed.');
    }
  };
  $cases['provider error is private and context leaves'] = static function (): void {
    $context = new McpToolCallContext();
    $tool = new CinatraNativePolicyTool(new ToolDefinition(ToolOperation::Write), new AccessManager(), $context, TRUE, TRUE);
    $result = $tool->executeNative();
    if ($result->ok || str_contains($result->message->message, 'credential') || $context->leaves !== 1) {
      throw new RuntimeException('Provider error leaked or context remained active.');
    }
  };
  $cases['provider error is logged by class and location only'] = static function (): void {
    $logger = new CinatraPolicyLogger();
    $tool = new CinatraNativePolicyTool(new ToolDefinition(ToolOperation::Read), new AccessManager(), new McpToolCallContext(), TRUE, TRUE, $logger);
    $result = $tool->executeNative();
    if ($result->ok || count($logger->records) !== 1) {
      throw new RuntimeException('A provider error was not logged exactly once.');
    }
    [$message, $context] = $logger->records[0];
    $logged = $message . ' ' . json_encode($context, JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES);
    if (($context['@class'] ?? NULL) !== RuntimeException::class
      || ($context['@file'] ?? NULL) !== basename(__FILE__)
      || !is_int($context['@line'] ?? NULL)
      || str_contains($logged, 'credential')
      || str_contains($logged, dirname(__FILE__))) {
      throw new RuntimeException('The provider error log line is incomplete or leaks the message or a path.');
    }
  };
  $cases['an anonymous exception class is logged without its defining path'] = static function (): void {
    $logger = new CinatraPolicyLogger();
    $failure = new class('private database credential must not leak') extends RuntimeException {};
    if (!str_contains($failure::class, __FILE__)) {
      throw new RuntimeException('The runtime anonymous class name no longer carries its defining path; this case is vacuous.');
    }
    $tool = new CinatraNativePolicyTool(new ToolDefinition(ToolOperation::Read), new AccessManager(), new McpToolCallContext(), TRUE, FALSE, $logger, $failure);
    $result = $tool->executeNative();
    if ($result->ok || count($logger->records) !== 1) {
      throw new RuntimeException('An anonymous provider error was not logged exactly once.');
    }
    [$message, $context] = $logger->records[0];
    $logged = $message . ' ' . json_encode($context, JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES);
    if (($context['@class'] ?? NULL) !== 'RuntimeException@anonymous'
      || ($context['@file'] ?? NULL) !== basename(__FILE__)
      || str_contains($logged, 'credential')
      || str_contains($logged, dirname(__FILE__))
      || str_contains($logged, '\\u0000')) {
      throw new RuntimeException('The anonymous provider error log line leaks its defining path or the message.');
    }
  };
  $cases['a failing logger keeps the private failure result'] = static function (): void {
    $logger = new class() extends CinatraPolicyLoggerBase {

      /**
       * Fails like a broken log channel.
       */
      public function error(string|\Stringable $message, array $context = []): void {
        throw new RuntimeException('log channel down');
      }

    };
    $tool = new CinatraNativePolicyTool(new ToolDefinition(ToolOperation::Read), new AccessManager(), new McpToolCallContext(), TRUE, TRUE, $logger);
    $result = $tool->executeNative();
    if ($result->ok || str_contains($result->message->message, 'credential')) {
      throw new RuntimeException('A failing logger changed the failure result.');
    }
  };
  $create_tool = static function (array $services): CinatraNativePolicyTool {
    $services['cinatra.protected_draft'] = new ProtectedDraftService();
    $tool = CinatraNativePolicyTool::create(new CinatraPolicyContainer($services), [], 'cinatra_policy', new ToolDefinition(ToolOperation::Read));
    if (!$tool instanceof CinatraNativePolicyTool) {
      throw new RuntimeException('create() did not return the tool.');
    }
    return $tool;
  };
  $cases['create without a logger factory leaves the logger unset'] = static function () use ($create_tool): void {
    if ($create_tool([])->acquiredLogger() !== NULL) {
      throw new RuntimeException('A logger was set without a logger factory.');
    }
  };
  $cases['create survives a logger factory that throws'] = static function () use ($create_tool): void {
    $tool = $create_tool(['logger.factory' => new CinatraPolicyLoggerFactory(NULL, TRUE)]);
    if ($tool->acquiredLogger() !== NULL) {
      throw new RuntimeException('A logger was set although the logger factory threw.');
    }
  };
  $cases['create ignores a logger channel that is not a PSR logger'] = static function () use ($create_tool): void {
    $tool = $create_tool(['logger.factory' => new CinatraPolicyLoggerFactory(new stdClass())]);
    if ($tool->acquiredLogger() !== NULL) {
      throw new RuntimeException('A non-PSR logger channel was set.');
    }
  };
  $cases['create ignores a logger factory that is not an object'] = static function () use ($create_tool): void {
    $tool = $create_tool(['logger.factory' => NULL]);
    if ($tool->acquiredLogger() !== NULL) {
      throw new RuntimeException('A logger was set from a missing logger factory object.');
    }
  };
  $cases['create sets the PSR logger of the cinatra channel'] = static function () use ($create_tool): void {
    $logger = new CinatraPolicyLogger();
    $factory = new CinatraPolicyLoggerFactory($logger);
    $tool = $create_tool(['logger.factory' => $factory]);
    if ($tool->acquiredLogger() !== $logger || $factory->requested !== ['cinatra']) {
      throw new RuntimeException('The PSR logger of the logger factory was not set.');
    }
  };
  // The plugin attributes are read with getArguments(), which builds the
  // argument objects from the doubles above and never the Tool attribute.
  $plugin_source = dirname(__DIR__) . '/src/Plugin/tool/Tool/';
  foreach (['WriteProtectedDraft', 'ReadProtectedRevision', 'WriteUnpublished', 'PublishUnpublished', 'WritePublished'] as $plugin) {
    require_once $plugin_source . $plugin . '.php';
  }
  $tool_arguments = static function (string $class): array {
    $attributes = (new ReflectionClass($class))->getAttributes('Drupal\tool\Attribute\Tool');
    if (count($attributes) !== 1) {
      throw new RuntimeException("$class does not declare exactly one Tool attribute.");
    }
    return $attributes[0]->getArguments();
  };
  $binding_inputs = [
    'nid' => 'integer',
    'language' => 'string',
    'expected_default_revision_id' => 'integer',
    'expected_latest_revision_id' => 'integer',
    'expected_changed' => 'integer',
    'workflow_fingerprint' => 'string',
    'preimage_fingerprint' => 'string',
  ];
  $unpublished_tools = [
    'Drupal\cinatra\Plugin\tool\Tool\WriteUnpublished' => [
      'cinatra_write_unpublished',
      'writeUnpublished',
      $binding_inputs + ['updates' => 'map', 'publish' => 'boolean'],
      ['publish'],
    ],
    'Drupal\cinatra\Plugin\tool\Tool\PublishUnpublished' => [
      'cinatra_publish_unpublished',
      'publishUnpublished',
      $binding_inputs,
      [],
    ],
    'Drupal\cinatra\Plugin\tool\Tool\WritePublished' => [
      'cinatra_write_published',
      'writePublished',
      $binding_inputs + ['updates' => 'map'],
      [],
    ],
  ];
  foreach ($unpublished_tools as $class => [$id, $method, $inputs, $optional]) {
    $cases["$id is declared as a write like the protected draft"] = static function () use ($tool_arguments, $class, $id, $inputs, $optional): void {
      $arguments = $tool_arguments($class);
      $draft = $tool_arguments('Drupal\cinatra\Plugin\tool\Tool\WriteProtectedDraft');
      $reflection = new ReflectionClass($class);
      if (($arguments['id'] ?? NULL) !== $id
        || ($arguments['operation'] ?? NULL) !== ToolOperation::Write
        || ($arguments['operation'] ?? NULL) !== ($draft['operation'] ?? NULL)
        || !$reflection->isFinal()
        || !$reflection->isSubclassOf(ProtectedDraftToolBase::class)) {
        throw new RuntimeException("$id is not a final protected write tool.");
      }
      // Same policy declaration keys as the protected draft tool: nothing
      // that would let the boundary treat this write differently.
      $keys = array_keys($arguments);
      $draft_keys = array_keys($draft);
      sort($keys);
      sort($draft_keys);
      if ($keys !== $draft_keys) {
        throw new RuntimeException("$id declares other attribute keys than the protected draft tool.");
      }
      $declared = [];
      foreach ($arguments['input_definitions'] as $name => $definition) {
        $declared[$name] = $definition->data_type;
        if ($definition->required === in_array($name, $optional, TRUE)) {
          throw new RuntimeException("$id input $name has the wrong required flag.");
        }
      }
      if ($declared !== $inputs) {
        throw new RuntimeException("$id declares other inputs than the binding.");
      }
      if (array_keys($arguments['output_definitions']) !== ['contract', 'result']) {
        throw new RuntimeException("$id declares other outputs than the protected contract.");
      }
    };
    $run = static function (AccessManager $manager, array $values) use ($class): array {
      $context = new McpToolCallContext();
      $service = new ProtectedDraftService($context);
      $tool = $class::create(new CinatraPolicyContainer([
        'cinatra.protected_draft' => $service,
        'mcp_tools.access_manager' => $manager,
        'mcp_tools.tool_call_context' => $context,
      ]), [], 'cinatra_policy', new ToolDefinition(ToolOperation::Write));
      (new ReflectionProperty($tool, 'currentUser'))->setValue($tool, new CinatraPolicyAccount(TRUE));
      $result = (new ReflectionMethod($tool, 'doExecute'))->invoke($tool, $values);
      return [$result, $service, $context];
    };
    $cases["$id calls only $method, inside the MCP context"] = static function () use ($run, $method, $id): void {
      $values = ['nid' => 19, 'language' => 'de'];
      [$result, $service, $context] = $run(new AccessManager(), $values);
      if (!$result->ok || $result->data['contract'] !== ProtectedDraftToolBase::CONTRACT
        || $service->calls !== [[$method, $values]]
        || $service->insideContext !== [TRUE]
        || $context->enters !== 1 || $context->leaves !== 1) {
        throw new RuntimeException("$id did not run its one service method.");
      }
    };
    $cases["$id is refused without write access"] = static function () use ($run, $id): void {
      foreach ([
        new AccessManager(['read']),
        new AccessManager(['read', 'write'], TRUE),
        new AccessManager(['read', 'write'], FALSE, FALSE),
      ] as $manager) {
        [$result, $service, $context] = $run($manager, ['nid' => 19]);
        if ($result->ok || $service->calls !== [] || $context->enters !== 0) {
          throw new RuntimeException("$id ran without write access.");
        }
      }
    };
  }
  $cases['cinatra_write_unpublished treats an omitted publish as no publish'] = static function (): void {
    $class = 'Drupal\cinatra\Plugin\tool\Tool\WriteUnpublished';
    $service = new ProtectedDraftService();
    $tool = $class::create(new CinatraPolicyContainer([
      'cinatra.protected_draft' => $service,
      'mcp_tools.access_manager' => new AccessManager(),
      'mcp_tools.tool_call_context' => new McpToolCallContext(),
    ]), [], 'cinatra_policy', new ToolDefinition(ToolOperation::Write));
    (new ReflectionProperty($tool, 'currentUser'))->setValue($tool, new CinatraPolicyAccount(TRUE));
    (new ReflectionMethod($tool, 'doExecute'))->invoke($tool, ['nid' => 19, 'publish' => NULL]);
    (new ReflectionMethod($tool, 'doExecute'))->invoke($tool, ['nid' => 19, 'publish' => TRUE]);
    $expected = [
      ['writeUnpublished', ['nid' => 19]],
      ['writeUnpublished', ['nid' => 19, 'publish' => TRUE]],
    ];
    if ($service->calls !== $expected) {
      throw new RuntimeException('The publish input was not passed as given.');
    }
  };
  $cases['the read tool stays a read'] = static function () use ($tool_arguments): void {
    if (($tool_arguments('Drupal\cinatra\Plugin\tool\Tool\ReadProtectedRevision')['operation'] ?? NULL) !== ToolOperation::Read) {
      throw new RuntimeException('The read tool is no longer a read.');
    }
  };

  $failures = 0;
  foreach ($cases as $name => $case) {
    try {
      $case();
      echo "PASS: $name\n";
    }
    catch (Throwable $e) {
      $failures++;
      fwrite(STDERR, "FAIL: $name: {$e->getMessage()}\n");
    }
  }
  echo count($cases) . " cases; $failures failures; 0 skipped (dependency doubles, not MCP runtime)\n";
  exit($failures ? 1 : 0);
}

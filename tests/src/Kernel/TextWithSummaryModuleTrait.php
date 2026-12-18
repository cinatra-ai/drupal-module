<?php

declare(strict_types=1);

namespace Drupal\Tests\cinatra\Kernel;

/**
 * Enables the module that owns the text_with_summary field type, if any.
 */
trait TextWithSummaryModuleTrait {

  /**
   * Enables the text_with_summary module on a core that ships it.
   *
   * Drupal 11.5 moved the text_with_summary field type and its config schema
   * from the text module to a module of the same name. Without that module,
   * the save of a node body field fails the config schema check. Older cores
   * do not have the module: there the text module owns the type.
   */
  protected function enableTextWithSummaryModule(): void {
    if (\Drupal::service('extension.list.module')->exists('text_with_summary')) {
      $this->enableModules(['text_with_summary']);
    }
  }

}

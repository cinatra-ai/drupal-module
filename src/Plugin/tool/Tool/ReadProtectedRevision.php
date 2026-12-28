<?php

declare(strict_types=1);

namespace Drupal\cinatra\Plugin\tool\Tool;

use Drupal\cinatra\ProtectedDraft\ProtectedDraftRefusal;
use Drupal\cinatra\Tool\ProtectedDraftToolBase;
use Drupal\Core\Plugin\Context\ContextDefinition;
use Drupal\Core\StringTranslation\TranslatableMarkup;
use Drupal\tool\Attribute\Tool;
use Drupal\tool\Tool\ToolOperation;
use Drupal\tool\TypedData\InputDefinition;

/**
 * Reads a protected preimage or one exact stored page revision.
 */
#[Tool(
  id: 'cinatra_read_protected_revision',
  label: new TranslatableMarkup('Read protected page revision'),
  description: new TranslatableMarkup('Read exact stored fields in the requested language. Omit revision_id to read the default preimage of a published or unpublished page and its revision/changed-time/workflow/content binding, which cinatra_write_protected_draft, cinatra_write_unpublished, cinatra_publish_unpublished and cinatra_write_published compare; omit language there too to read the original translation, whose code the result reports in language. Supply revision_id to read that exact revision; never substitutes the default or latest.'),
  operation: ToolOperation::Read,
  input_definitions: [
    'nid' => new InputDefinition(
      data_type: 'integer',
      label: new TranslatableMarkup('Node ID'),
      description: new TranslatableMarkup('Identifier of the existing page to read or edit.'),
      required: TRUE,
    ),
    'language' => new InputDefinition(
      data_type: 'string',
      label: new TranslatableMarkup('Exact language code'),
      description: new TranslatableMarkup('Exact language code of an existing page translation; no fallback language is used. Omit it, without revision_id, to read the original translation.'),
      required: FALSE,
    ),
    'fields' => new InputDefinition(
      data_type: 'list',
      label: new TranslatableMarkup('Canonical stored field names'),
      description: new TranslatableMarkup('Canonical names of the readable stored fields to return.'),
      required: TRUE,
    ),
    'revision_id' => new InputDefinition(
      data_type: 'integer',
      label: new TranslatableMarkup('Exact revision ID'),
      description: new TranslatableMarkup('Exact stored revision to read. Omit to prepare the default preimage.'),
      required: FALSE,
    ),
  ],
  output_definitions: [
    'contract' => new ContextDefinition(data_type: 'string', label: new TranslatableMarkup('Protected revision contract')),
    'result' => new ContextDefinition(data_type: 'map', label: new TranslatableMarkup('Stored revision and structured field values')),
  ],
)]
final class ReadProtectedRevision extends ProtectedDraftToolBase {

  /**
   * Runs the requested protected revision operation.
   */
  protected function runProtectedOperation(array $values): array {
    $language = $values['language'] ?? NULL;
    if (isset($values['revision_id'])) {
      if ($language === NULL) {
        throw new ProtectedDraftRefusal('An exact stored revision needs its exact language.');
      }
      return $this->protectedDraft->read($values['nid'], $values['revision_id'], $language, $values['fields']);
    }
    return $this->protectedDraft->prepare($values['nid'], $language, $values['fields']);
  }

}

/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
/**
 * For versioning (`versioning.deletionMode`): the fields REMOVED from a deleted
 * event in each deletion mode (`attachments` listed: its files are removed too).
 */
const DeletionModesFields: Record<string, string[]> = {
  'keep-everything': [
    'integrity'
  ],
  'keep-authors': [
    'streamIds',
    'time',
    'endTime',
    'type',
    'content',
    'description',
    'attachments',
    'clientData',
    'trashed',
    'created',
    'createdBy',
    'integrity'
  ],
  'keep-nothing': [
    'streamIds',
    'time',
    'endTime',
    'type',
    'content',
    'description',
    'attachments',
    'clientData',
    'trashed',
    'created',
    'createdBy',
    'modified',
    'modifiedBy',
    'integrity'
  ]
};

/** The `versioning` settings a store reads: `versioning` of the configuration. */
type VersioningSettings = { deletionMode?: string; forceKeepHistory?: boolean } | null | undefined;

type DeletionSettings = {
  mode: string;
  fields: string[];
  removeAttachments: boolean;
};

/**
 * What a deletion keeps, from the settings as they are now. The stores call
 * it at each deletion: their settings read the configuration at each access
 * (mall), so a value of the platform store applies to the next deletion.
 */
function deletionSettingsOf (versioning: VersioningSettings): DeletionSettings {
  const mode = versioning?.deletionMode || 'keep-nothing';
  const fields = DeletionModesFields[mode] || ['integrity'];
  return { mode, fields, removeAttachments: fields.includes('attachments') };
}

/** Whether an update or a deletion keeps the previous version, from the settings as they are now. */
function keepsHistory (versioning: VersioningSettings): boolean {
  return versioning?.forceKeepHistory === true;
}

export { DeletionModesFields, deletionSettingsOf, keepsHistory };
export type { DeletionSettings, VersioningSettings };

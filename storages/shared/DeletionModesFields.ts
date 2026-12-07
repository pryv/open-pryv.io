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

export { DeletionModesFields };

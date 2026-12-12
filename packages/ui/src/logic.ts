/*! @zodal/ui logic · SPDX-License-Identifier: Apache-2.0 · Copyright 2026 Thor Whalen */
/**
 * `@zodal/ui/logic`: the framework-free logic that needs no schema, on its own entry.
 *
 * This is the only path to these modules (the root entry does not repeat them). Nothing in it
 * imports `zod` or `@zodal/core`, so a renderer can bundle it into one small file for a page
 * that has no bundler and no Zod (a test keeps it that way). Today: label families, the
 * headless controller of a labelled list, and the row swipe gesture.
 */

export {
  ALL_VIEW,
  LABEL_SEPARATOR,
  MAIN_VIEW,
  MAX_LABEL_LENGTH,
  TRIAGE_LABEL_SCHEME,
  applyLabel,
  canPurge,
  countLabelViews,
  defineLabelScheme,
  describeLabel,
  describeLabelChange,
  labelStatusText,
  labelViewFilter,
  familyOf,
  familyOptions,
  freeLabelOptions,
  hasLabel,
  impliedLabels,
  inLabelView,
  isHidden,
  labelHead,
  labelInFamily,
  labelSchemeProblems,
  labelViews,
  removeLabel,
  resolveCustomLabel,
  revertLabelChange,
  runLabelAction,
  slugifyLabel,
  swipeActions,
  toggleLabel,
} from './logic/label-families.js';
export type {
  CustomLabelResult,
  LabelAction,
  LabelChange,
  LabelDef,
  LabelFamily,
  LabelScheme,
  LabelView,
  LabelViewNames,
  SwipeActionOptions,
  LabelViewFilter,
  LabelWords,
} from './logic/label-families.js';

export {
  DEFAULT_SWIPE_SETTINGS,
  SWIPE_IDLE,
  resolveSwipeSettings,
  swipeCancel,
  swipeClose,
  swipeEnd,
  swipeMove,
  swipeOpen,
  swipeProgress,
  swipeStart,
} from './logic/swipe.js';
export type {
  SwipeSide,
  SwipeGeometry,
  SwipeOutcome,
  SwipePhase,
  SwipePoint,
  SwipeSettings,
  SwipeState,
} from './logic/swipe.js';

export {
  DEFAULT_LABEL_CONTROLLER_MESSAGES,
  DEFAULT_UNDO_DEPTH,
  createLabelController,
} from './logic/label-controller.js';
export type {
  LabelChangeOptions,
  LabelController,
  LabelControllerMessages,
  LabelControllerOptions,
  LabelItemChange,
  LabelVia,
  LabelledChange,
  UndoOffer,
} from './logic/label-controller.js';

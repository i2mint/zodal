/**
 * `@zodal/ui/logic`: the framework-free logic that needs no schema, on its own entry.
 *
 * Everything here is also exported from `@zodal/ui`. This entry exists for a page that has no
 * bundler and no Zod: nothing in it imports `zod` or `@zodal/core`, so a renderer can bundle it
 * into one small file (a test keeps it that way). Today: label families and the row swipe gesture.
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
  SwipeSide,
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
  SwipeGeometry,
  SwipeOutcome,
  SwipePhase,
  SwipePoint,
  SwipeSettings,
  SwipeState,
} from './logic/swipe.js';

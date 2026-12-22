/*! @zodal/ui logic · SPDX-License-Identifier: Apache-2.0 · Copyright 2026 Thor Whalen */
/**
 * `@zodal/ui/logic`: the framework-free logic that needs no schema, on its own entry.
 *
 * This is the only path to the label, swipe and calendar modules (the root entry does not repeat them).
 * Nothing in it imports `zod` or `@zodal/core` at run time, so a renderer can bundle it into one
 * small file for a page that has no bundler and no Zod (a test keeps it that way). Today: label
 * families, the headless controller of a labelled list, the row swipe gesture, the month grid and
 * the agenda of a calendar with its `.ics` export, and the action feedback a button shows (also on the root entry, the same functions).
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
  withLabelName,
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

export {
  addDays,
  addMonths,
  agenda,
  datesFrom,
  dayLabel,
  dayOf,
  daysBetween,
  isDay,
  monthGrid,
  monthLabel,
  monthOf,
  weekdayLabels,
} from './logic/calendar.js';
export type {
  Agenda,
  AgendaOptions,
  AgendaSettings,
  CalendarBar,
  CalendarDay,
  CalendarWeek,
  DateFields,
  Day,
  ItemDates,
  Month,
  MonthGrid,
  MonthGridOptions,
  MonthGridSettings,
  PlacedItem,
  Weekday,
} from './logic/calendar.js';

export { toICalendar } from './logic/icalendar.js';
export type { ICalendarEvent, ICalendarFile, ICalendarOptions } from './logic/icalendar.js';

export { FEEDBACK_MS, feedbackFor, createActionFeedback, isCommandFailure } from './logic/feedback.js';
export type { ActionFeedback, ActionFeedbackOptions, ActionFeedbackState, ActionStatus, FeedbackClock, FeedbackLevel } from './logic/feedback.js';

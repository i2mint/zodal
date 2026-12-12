# Label and triage-state models for decluttering a list without deleting

<!-- glance: off: a reference report with its evidence, read in full by whoever builds on it; the page to glance at is synthesis.md -->

Research theme 4 for the "labelled collection" web component. Date: 2026-12-12. Method: 24 web searches and 17 page fetches this session; no search was refused. References marked (unverified) were seen only as search results or snippets, not opened. Estimates are labelled.

## Summary and recommendation

- Use one path-style label per item in an exclusive "disposition" slot, plus free multi-labels. A specific label is stored as a path (`archive/done`), and its family (`archive`) is derived by prefix match, so "a specific demotion label always carries the family label" holds by construction and cannot drift. Obsidian's nested-tag rule is the precedent for prefix matching [23], GitLab's scoped labels for one-value-per-scope exclusivity [21].
- Demoted items are kept and filtered out of the default view, as Gmail's Archive does [3]. Permanent delete exists only from the archived state; Trello is the one verified product with exactly that gate [15]. Most products instead use a timed trash (30 days in Gmail, Linear, Photos) [4][10][19].
- Reasons are optional and post-hoc: the swipe applies the family default, and a "Change" chip on the undo toast picks the specific label. Linear, GitHub and Jira capture reasons at close time, but I found no study showing that asking at dismiss time helps, and weak evidence that vague reason menus annoy users [35].
- "Copied" is a separate system mark with a timestamp and a kind (content or reference), not a disposition.

| Role | Name (path) | Meaning | Lucide icon |
|---|---|---|---|
| Demotion family, default | Archive (`archive`) | out of the main view, kept, restorable | `archive` |
| Demotion specific | Done (`archive/done`) | handled | `circle-check` |
| Demotion specific | Dropped (`archive/dropped`) | no longer relevant | `circle-x` |
| Demotion specific | Duplicate (`archive/duplicate`) | answered elsewhere | `merge` |
| Demotion specific | Shelved (`archive/shelved`) | keep as reference, not in my list | `library` |
| Demotion specific | Noise (`archive/noise`) | not mine, not useful | `bell-off` |
| Promotion family, default | Saved (`saved`) | worth returning to | `bookmark` |
| Promotion specific | Pinned (`saved/pinned`) | stays at the top of the main view | `pin` |
| Promotion specific | Follow up (`saved/followup`) | I need to act on it | `flag` |
| Promotion specific (optional) | Waiting (`saved/waiting`) | waiting on someone or something | `hourglass` |
| Copy mark (system) | Copied (`copied`) | content or reference was taken elsewhere | `copy-check` |
| Copy actions | Copy / Copy link | content; agent-resolvable reference | `copy`, `link` |

All icon names were checked against the Lucide tag index this session.

## 1. How products model "out of the way but kept"

An earlier triage survey covers seen/later/done, snooze and resurfacing [1]; this table adds disposition and delete rules. "Not verified" means I could not open a source for the cell.

| Product | States / labels | State (exclusive) or label (multi)? | Reasons captured? | Where demoted items go; how they return | Permanent delete rule |
|---|---|---|---|---|---|
| Gmail | Archive, labels, Trash; star/important/mute not verified | Labels are multi; Archive is removal from Inbox, item stays under All Mail; a reply returns it to the inbox [3] | No | All Mail; reply or relabel | Two-step: Trash, auto-purged after 30 days [4] (unverified) |
| Apple Mail | Archive, flag colours, Remind Me, Mute | Not verified (the Apple page fetched had no content on these) | Not verified | Not verified | Not verified |
| Outlook | Archive folder, Sweep, Flag, Pin, Categories, Focused/Other | Archive and Focused/Other are folder-like states; Categories are multi colour labels [5] (unverified) | No | Archive folder; "Move to" restores | Sweep not offered in Deleted Items; purge rule not verified |
| Superhuman | Done, Remind Me, splits | Done is the archive state; reply returns it to the inbox [6] (unverified) | No | Done folder, searchable | Not verified |
| HEY | Screener yes/no, Imbox, The Feed, Paper Trail, Set Aside, Reply Later | Mutually exclusive places for a sender's mail, plus Set Aside and Reply Later stacks [7] (unverified) | Screener decision is the reason | Paper Trail "out of the way, easy to find"; Set Aside for reference | Not verified |
| Things 3 | Inbox, Today, Anytime, Someday, Logbook, Trash | Exclusive lists; Someday is "undecided", Logbook holds finished and cancelled [8] (unverified) | Completed vs cancelled | Logbook (kept indefinitely) | Trash, then emptying erases it [8] |
| Todoist | Complete, archive (projects and sections only) | Tasks cannot be archived, only completed or deleted [16] (unverified) | No | Completed view | Delete completed tasks in bulk, per project [16] |
| Linear | Triage: accept, decline, duplicate, snooze; Canceled, Backlog | Decline moves to a Canceled status type; duplicate merges into a canonical issue and cancels [9] | Optional comment on decline [9] | Auto-archive after a configurable period, restorable [10] | Delete is manual and direct, kept 30 days under "Recently deleted" [10] |
| GitHub issues | Close as Done, Not planned, Duplicate | One close reason per issue [11] | Yes, the reason is the state | Closed list | Not covered on the page fetched |
| GitHub notifications | Done, Saved, Unsubscribe | Saved is a flag; Done removes from inbox [12] (unverified) | No | `is:done`, `is:saved`; Done kept 3 months, Saved indefinitely on one version of the docs, 5 months on another [12] | Time-based expiry |
| Jira | Resolutions Done, Won't Do, Duplicate, Cannot Reproduce | One resolution per issue, admin-editable [13] (unverified) | Yes | Resolved issues | Not verified |
| Readwise Reader | Inbox, Later, Shortlist, Archive | Exclusive locations | No | Not verified (docs page returned 404) | Not verified |
| Pocket, Instapaper | Archive, favourite, tags | Archive is a state; Instapaper keeps tags but separates them in an Archive tab [17] (unverified) | No | Archive section | Pocket delete was permanent; Instapaper puts delete behind a hard press on the archive button [17]. Pocket shut down in July 2025 [17] |
| Slack | Later (In progress, Archived, Completed), now To-dos and Saved | Exclusive tabs; in the migration, in-progress items without a reminder become Saved, archived become Saved [14] (unverified) | No | Saved | Not verified |
| Notion, Basecamp | Not verified | | | Basecamp: a 2011 post describes recovery of deleted projects for no more than 30 days [20] (unverified) | |
| Trello | Archive vs delete | Archive is a state | No | Archived items list | "To delete a card, you must first archive it" [15] |
| Zendesk | New, Open, Pending, On-hold, Solved, Closed | Exclusive status; Closed is set by the system and cannot be reopened by the requester [18] (unverified) | Pending vs On-hold encode what is awaited | Closed | Not a delete |
| Apple Photos | Hidden, Recently Deleted | Hidden is a state; deleted items are recoverable for 30 days [19] (unverified) | No | Hidden album; Recently Deleted | Two-step (30 days) |

Products whose permanent delete is only reachable from a kept state: Trello (archive first) [15]; Gmail, Photos, Things and Linear use a trash that is itself the second step, called Trash, Recently Deleted, Trash and "Recently deleted issues" respectively [4][19][8][10]. Linear shows the counter-case, since a delete does not require archiving first [10]. The component's rule (delete only from already-demoted items) matches Trello's, and a trash window could be added as an optional seam.

## 2. State versus label, and implication

One exclusive disposition plus free labels is the better fit, with a caveat. The everything-is-a-label model (Gmail: Archive is "no Inbox label", labels multi) is simple and orthogonal, but it cannot say that an item must be in exactly one of main, saved or archived, and it forces the UI to infer a state from label combinations. My recommendation is therefore a hybrid: a single disposition slot (inference) holding a path, plus an unconstrained set of ordinary labels.

- Exclusive within a scope has direct precedent: GitLab scoped labels `key::value` cannot coexist with the same key, and a nested scope shares everything before the last `::` [21]. Applying a new value replaces the old one [21].
- Parent matching has direct precedent: Obsidian's `tag:inbox` matches `#inbox` and nested tags such as `#inbox/to-read` [23] (unverified). Users report wanting an exact-parent match, so offer "exactly this label" as a filter option.
- Implication as a stored fact exists in tag systems: Hydrus parents say every file with C also has P, allow several parents, forbid loops, and can be virtual, that is shown without adding the tag [24][2]. I did not open Danbooru's own help (not found by search), Stack Overflow synonyms or SKOS broader/narrower, so I do not rely on them here.
- Gmail nests labels, a feature that began in Labs in 2010 [22]; the API takes `/` and auto-creates missing parents by default [37]. Whether applying a Gmail sub-label also applies the parent I could not verify, so I do not claim it.
- Stored versus derived: store only the leaf path and derive ancestors. Derived implication cannot drift, needs no migration when a family is renamed, and makes a custom label created under `archive/` demotion by definition. Cost: a query must be prefix-aware, which is cheap.

## 3. Reasons for demotion and promotion: what the research says

- Email doubles as task manager and archive, which is what overloads inboxes [25]. A revisit found little evidence of distinct user strategies; most users sit in a middle ground [26] (unverified). Bellotti et al. built a task-centred email tool on the same premise [31] (unverified).
- Filing effort may not pay: in a study reported as 345 users and about 85,000 re-finding episodes, filers were not faster than searchers [27]. Figures come from secondary coverage; check the paper before quoting (unverified).
- Keeping is the default: Bergman and Whittaker's book frames digital collections as curation [28], and a 2019 paper summarises their prospect-theory account of why people keep everything [29] (unverified). A 2025 paper reports deletion is under-adopted and can hurt retrieval [30] (unverified). I could not confirm that the book uses the phrase "deletion paradox".
- A 2019 interview and survey study revisits how people triage email, with no category counts I could use [34] (unverified). Deferral set: GTD's do/defer/delegate/drop and Inbox Zero's five verbs are summarised in the earlier survey [1], not re-opened here.
- How many categories are usable: I found no study giving a number. Danis et al. found managers create more categories and a more differentiated structure than non-managers [32] (unverified); a Google paper notes it is rare for users to apply more than one label to a conversation and warns that overlapping name sets add choices [33] (unverified). My estimate: at most about five built-in demotion and three promotion labels.
- Asking for a reason at dismiss time: no direct study found. Closest evidence is a small formative study (15 participants) where "Not interested" reason options were too vague for most, and many were unsure the feedback was used [35] (unverified; the source paper is not confirmed). Interview data say most users simply do nothing rather than give feedback [35]. Against that, Linear, GitHub and Jira ask for a reason, but at close time and as one selection, not a form [9][11][13].
- Disconfirming points for this design: filing not helping re-finding [27] argues for few labels and strong search; the finding of no distinct strategies [26] argues against assuming users want rich dispositions; and no product I opened captures a reason at swipe time.

## 4. Naming notes

- "Archive" is the broadest known word (Gmail [3], Trello [15], Outlook [5]) and is both noun and verb. Its risk is that in Gmail it covers handled and unhandled mail alike, which is why the specific labels exist.
- "Done" is used by Superhuman [6], GitHub [11][12] and Jira [13], but as the family default it implies completion, so it is a specific here.
- "Dropped" follows GTD's "drop" [1]; Jira says "Won't Do" [13] and GitHub "Not planned" [11], both longer and awkward to translate. Linear's "Declined" implies a request [9]. "Dismissed" is generic for notifications.
- "Duplicate" is used identically by Linear, GitHub and Jira [9][11][13]. Allow an optional pointer to the canonical item, as Linear does [9].
- "Shelved" has no exact product match; nearest is HEY's "Set Aside" [7] and the GTD "reference" list. I avoided "Reference" because the copy action produces a "reference" too (section 6).
- "Noise": HEY's Screener "No" [7] and Outlook's "Other" [5] are close in function.
- "Saved" is used by GitHub [12] and Slack [14]. "Later" is the other obvious word (Slack's old tab, HEY's Reply Later [7]) but Slack is retiring it in favour of To-dos and Saved [14] (unverified), and "later" reads as a time (snooze). Snooze is out of scope here; see [1].
- "Pinned" matches Outlook Pin [5]; "Follow up" matches Outlook's flag-for-follow-up [5]; "Waiting" echoes GTD waiting-for [1] and Zendesk's Pending and On-hold [18].
- "Copied" is literal: the component knows only that text left it. "Sent", "handed off" and "taken" claim more than the component knows. I found no product that marks an item as copied (not specifically searched for).
- i18n risks (estimate, no sources): "Archive" and "Done" translate well; "Dropped", "Shelved", "Noise" are idiomatic and will need translators' notes; Lucide icons are language-free, so keep icon plus label.

## 5. Custom labels and filtering

Verified facts: Gmail allows up to 5,000 labels and 100 custom colours and lets labels nest under another [36]. The page does not state name length, nesting depth or what removing a label does to mail [36]. Gmail's API creates nested labels with `/` [37].

Recommended rules (inference and estimates, not product-sourced unless marked):

- Create inline: typing in the picker offers "Create <text>" as the last row; creating under a family is done by typing the family prefix (`archive/`).
- Normalise: trim, collapse inner whitespace, compare case-insensitively, keep first-seen casing, forbid empty segments. Maximum 40 characters per segment (estimate; no product limit found).
- Colour: auto-assign from a fixed palette by hash of the name, editable; never carry meaning by colour alone.
- Rename renames the path prefix, so children move and the family implication follows. Merge is a rename onto an existing label. Deleting a label removes it from items and never deletes items (the component's core promise; Gmail's behaviour is not stated [36]).
- Picker order: system labels, then recently used, then alphabetical; add a search box once there are more than about eight labels (estimate).
- Filtering follows the usual faceted-filter convention, which zodal's renderer guide also states [38]: OR within a facet, AND across facets, an explicit "No label" option, a visible count per option computed under the other active filters (estimate), and chips showing the active filter. The default view excludes `archive`; built-in views are Main, Saved, Archive and All; users can save a filter as a view.

## 6. A copyable, agent-resolvable reference

Prior art. Slack message permalinks combine channel id and a message timestamp [39] (unverified). Obsidian URIs name vault and file, or a vault id [40] (unverified). `mid:` URLs identify a message by its globally unique Message-ID, with an optional content-id for a part [41]. URNs aim to be persistent and location-independent, and their r-, q- and f-components are ignored when comparing names [42]. MCP resources are identified by a URI, read with `resources/read`, carry optional `title`, `name` and `description`, and a missing one returns error -32002 [43]. W3C Web Annotation pairs a target with a State (version) and layered selectors; text-quote selectors survive edits better than position offsets [44]. llms.txt is a markdown file of titled links meant for agents [45]. "Copy as Markdown", Linear issue keys and "copy for AI" buttons I know of but did not verify with a source.

What makes an id stable: an identity minted at creation and independent of content, title, labels and position (ULID or UUID), with the revision kept apart as an optional hash. URN equivalence ignoring query and fragment parts [42] and the Annotation model's separate State [44] both support that split.

Recommended copied text, one line, so a human sees a title and an agent sees an address and a command:

`[Title, truncated to about 80 characters](scheme://collection/ITEM_ID) | resolve: <cli> get collection/ITEM_ID`

- The URI is also valid as an MCP resource URI, so the same string works with `resources/read` [43].
- The title is a hint, never identity. The command repeats the id so an agent without URI handling can run it; it must work with the id alone.
- Add `#rev=<hash>` only when the copy should pin a version.
- Copying content appends that same line as a footer, so pasted text stays traceable. Both copies write a `copied` mark with kind, timestamp and no destination.

## Standard terminology

- Disposition: what the person decided about an item, separate from the item's own state [1]. Triage: sorting items by what to do next [1]. Archive: remove from the working view, keep. Snooze: hide until a time or a change [1]. Dismiss: remove a notification, sense varies by product.
- Label, tag, facet, system label: the project's own terminology survey covers label versus tag versus folder [2]. Gmail's labels are multi and some are system ones; in the component, system labels are the `archive` and `saved` families and `copied`, user labels are everything else.

## Not asked, but important

- Undo for every swipe, since nothing is destructive; Linear offers immediate undo for deletes [10].
- Resurfacing: Gmail and Superhuman return an archived thread on reply [3][6]. Make "return to Main when the item changes" an option, off by default (inference).
- Purge gate: bulk delete lists archived items only, with count and typed confirmation; an optional trash window follows the 30-day convention [4][10][19].
- Record who labelled (person or agent) and when; labels as a set with timestamps merge cleanly across devices (inference).

## Not run or not verified

Not searched or not resolved: Notion, Readwise Reader (docs URL returned 404), Apple Mail (page had no relevant content), Intercom, current Basecamp docs, Danbooru's own help page (not found), Stack Overflow synonyms, SKOS, Linear issue keys and "copy for AI" buttons, Gmail sub-label parent behaviour, any study of label counts per user or of reason-at-dismiss friction. 

## REFERENCES

1. [crowsnest: triage UX for a many-session report](https://github.com/addaix/crowsnest/blob/main/crowsnest/data/skills/crowsnest-report/references/triage-ux.md) (partially read)
2. [polytag: terminology research](https://github.com/i2mint/polytag/blob/main/docs/research/terminology.md) (partially read)
3. [Gmail: archive messages](https://support.google.com/mail/answer/6576)
4. [Gmail: delete or recover messages](https://support.google.com/mail/answer/7401) (unverified)
5. [Outlook on the web: Archive, Sweep and other tools](https://support.microsoft.com/office/49b26f63-6399-4b4a-a580-14b9b1efe96d) (unverified)
6. [Superhuman: Remind Me](https://help.superhuman.com/hc/en-us/articles/43822934607251-Remind-Me) (unverified)
7. [HEY features](https://hey.com/features/) (unverified)
8. [Things support article](https://culturedcode.com/things/support/articles/4001304/) (unverified)
9. [Linear: Triage](https://linear.app/docs/triage)
10. [Linear: delete and archive issues](https://linear.app/docs/delete-archive-issues)
11. [GitHub: closing an issue](https://docs.github.com/en/issues/tracking-your-work-with-issues/administering-issues/closing-an-issue)
12. [GitHub: managing notifications from your inbox](https://docs.github.com/en/subscriptions-and-notifications/how-tos/viewing-and-triaging-notifications/managing-notifications-from-your-inbox) (unverified)
13. [Atlassian: statuses, priorities and resolutions](https://support.atlassian.com/jira-cloud-administration/docs/what-are-issue-statuses-priorities-and-resolutions/) (unverified)
14. [Slack: Later is now To-dos](https://slack.com/help/articles/55757634348435-Later-is-now-To-dos) (unverified)
15. [Trello: archiving and deleting cards](https://support.atlassian.com/trello/docs/archiving-and-deleting-cards/)
16. [Todoist: view completed tasks](https://todoist.com/help/articles/view-completed-tasks) (unverified)
17. [Mozilla: what is the Archive (Pocket)](https://support.mozilla.org/en-US/kb/what-is-the-archive) (unverified)
18. [Zendesk: ticket lifecycle and statuses](https://support.zendesk.com/hc/en-us/articles/8263915942938-About-the-ticket-lifecycle-and-ticket-statuses) (unverified)
19. [Apple: recover deleted photos](https://support.apple.com/124460) (unverified)
20. [Signal v. Noise: restoring deleted data in Basecamp](https://signalvnoise.com/posts/3056-restoring-deleted-data-in-basecamp) (unverified)
21. [GitLab: labels](https://docs.gitlab.com/user/project/labels/)
22. [Gmail blog: nested labels (2010)](https://gmail.googleblog.com/2010/04/new-in-labs-nested-labels-and-message.html)  (unverified)
23. [Obsidian: tags](https://obsidian.md/help/tags) (unverified)
24. [Hydrus: tag parents](https://hydrusnetwork.github.io/hydrus/advanced_parents.html) (unverified; via [2])
25. [Whittaker and Sidner, Email overload, CHI 1996](https://doi.org/10.1145/238386.238530) (unverified)
26. [Fisher et al., revisiting email overload, 2006](https://www.microsoft.com/en-us/research/?p=152080) (unverified)
27. [Whittaker et al., Am I wasting my time organizing email, CHI 2011](https://research.ibm.com/publications/am-i-wasting-my-time-organizing-email-a-study-of-email-refinding) (unverified)
28. [Bergman and Whittaker, The Science of Managing Our Digital Stuff, 2016](https://academic.oup.com/mit-press-scholarship-online/book/22884) (unverified)
29. [Vitale et al., 2019](https://www.cs.ubc.ca/labs/edapt/papers/vitale2019.pdf) (unverified)
30. [Deletion Considered Harmful, 2025](https://arxiv.org/abs/2512.23907) (unverified)
31. [Bellotti et al., Taking email to task, CHI 2003](https://doi.org/10.1145/642611.642672) (unverified)
32. [Danis et al., CHI 2005](https://www.cs.jhu.edu/~mdredze/publications/danis_chi2005.pdf) (unverified)
33. [Google research paper on Gmail labels](https://research.google.com/pubs/archive/36334.pdf) (unverified)
34. [Email triage study, CHIIR 2019](https://www.microsoft.com/en-us/research/uploads/prod/2019/02/Email_Triage_CHIIR19.pdf) (unverified)
35. [Hesitation and Tolerance in Recommender Systems](https://arxiv.org/abs/2412.09950) (unverified; the 15-participant study may be a different paper)
36. [Gmail: create and manage labels](https://support.google.com/mail/answer/118708)
37. [Gmail API: create_label](https://developers.google.com/workspace/gmail/api/reference/mcp/tools_list/create_label) (unverified)
38. [zodal: renderer guide, "Tag Fields and Operations"](https://github.com/i2mint/zodal/blob/main/.claude/skills/zodal-ui-renderer/SKILL.md)
39. [Slack: chat.getPermalink](https://docs.slack.dev/reference/methods/chat.getPermalink) (unverified)
40. [Obsidian URI](https://obsidian.md/help/uri) (unverified)
41. [RFC 2392: mid and cid URL schemes](https://www.rfc-editor.org/rfc/rfc2392.html)
42. [RFC 8141: Uniform Resource Names](https://www.rfc-editor.org/rfc/rfc8141.html)
43. [MCP specification: resources](https://modelcontextprotocol.io/specification/2025-06-18/server/resources)
44. [W3C Web Annotation Data Model](https://www.w3.org/TR/annotation-model/) (read first 100,000 of 137,987 characters)
45. [llms.txt proposal](https://llmstxt.org/)

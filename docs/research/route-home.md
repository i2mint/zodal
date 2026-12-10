# Where a route primitive lives (zodal#148)

Verdict (2026-12-10): a new workspace package here, `packages/route`. Many apps hand-roll the same 60–140 line `route.ts`; nothing in the fleet provides it; the libraries looked at either want to own the render tree (TanStack Router, React Router), cover only query params (nuqs) or are untyped (wouter), and none supplies the policy (`leave` that never leaves the app, never pushing the address shown). Worth studying again if the history seam grows: `@tanstack/history`.

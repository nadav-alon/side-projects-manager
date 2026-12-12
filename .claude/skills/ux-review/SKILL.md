---
name: ux-review
description: Walk a project's flows in a browser on a phone and a desktop, and report how the app feels — layout, ease of use, feedback, friction, copy, consistency.
disable-model-invocation: true
---

Reviews how one project's app feels to use, and stops there. The ticket argument is the go-ahead
for every step below. A run may be unattended, with nobody to answer a question, so each step
carries straight into the next, ending only at a stop a step names or at the report. Nothing is
committed or pushed, and no tracked file is edited.

The argument is the ticket (number or URL). Name the repo explicitly (`--repo <owner>/<repo>`)
whenever `origin` is not a GitHub remote.

## 1. Read the ticket

`gh issue view <ticket>`. Take from it the flows or screens to walk and the scenario to seed the
app with. With no scenario named, use `owner-with-items`. Done when you hold a list of flows and
one scenario name, and the app if the ticket names one on a line
`App: <name>`. A ticket naming none is for a single-app project.

## 2. Start the app

Check `package.json` for a `ux` script. With none, stop: hand back saying the project has no `ux`
script, and report nothing else.

Otherwise run `npm ci`, then `npm run ux -- --app <app> --scenario <name>` in the background when step 1 found an app, and
`npm run ux -- --scenario <name>` when it did not. Wait for the
URL it prints, and use that URL for every step below. Done when the URL answers.

## 3. Walk the flows

Drive the app with Playwright MCP, walking every flow from step 1 in this order:

1. An Android phone: 412×915 viewport, touch enabled. This pass comes first and gets the most
   attention; the app is used on a phone.
2. One desktop pass at 1280×800.

Each pass runs in the light theme and again in the dark one: emulate `prefers-color-scheme` for
each, and where the app has its own theme setting, set that to match too.

### Signing in through a popup

When the app signs in through the Firebase Auth emulator's Google popup, drive it as a person would,
one step at a time:

1. Click the app's own sign-in control.
2. List the tabs with `browser_tabs`, then switch to the popup's.
3. Pick the scenario's account in the emulator's chooser: the one the `ux` script's output names for
   the scenario. If it names none, take the chooser's only account; if there are several, say so in
   the report rather than guess.
4. The popup usually closes itself once an account is picked. List the tabs again and select the
   app's if it is not already the current one.

Never call `signInWithPopup`, or await anything else that waits on user interaction, inside
`browser_run_code_unsafe` or `browser_evaluate`: nobody completes the popup there, so the call never
returns and the run stalls until the sandbox kills it.

Done when every flow has been walked in all four combinations.

## 4. Judge feel only

Judge against this rubric, and nothing else:

- **Layout**: what overflows, crowds, or sits out of reach on the viewport.
- **Ease of use**: small or cramped targets; text that should be clickable but isn't; something
  clickable that doesn't look it; a gesture a person would expect (swipe, pull, long-press) that is
  missing; anything that works only on hover, on a touch viewport.
- **Feedback states**: loading, empty, error and offline each shown sensibly; every action
  acknowledged.
- **Flow friction**: steps that could be fewer, dead ends, information asked for twice.
- **Copy**: wording that is unclear, inconsistent, or wrong in tone.
- **Visual consistency**: the same element looking different from one screen to the next.
  Whether the look conforms to Material 3, its colour roles, type scale and spacing, is
  `design-review`'s, not this one's: not a finding here.

A functional bug — something that is broken rather than awkward — is not a finding. File it as a
`suggestion` discovery instead: it is work the ticket doesn't cover, and it rides alongside the
findings rather than stopping the run.

## 5. Report

Stop the app. Output the findings, each under its own heading
`### Finding <n>: <short title>`, with these lines under it:

- Screen: the screen or route;
- Repro: steps, including the viewport and theme;
- What feels off: what is wrong there;
- Suggested fix: the change.
- Repo: `household-ui` only for a shared theme token or component, in the kit's own repo or in
  `household`, whose `ui/` holds it. Write `household-ui` either way; the loop files one in `household`
  itself, labelled `pkg:ui`. Omit the line for this project.

The loop reads each heading as one finding and files it as its own `needs-triage` ticket, then
closes this ticket with a comment linking them: so a finding is complete on its own, and a report
with no such headings is handed back instead. Never commit, push, or open a pull request, and
never file a ticket yourself: the loop does.

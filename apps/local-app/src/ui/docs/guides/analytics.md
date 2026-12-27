---
title: 'Analytics'
description: 'Read the numbers of a project, open the work behind them and understand the gap labels'
slug: 'analytics'
category: 'guides'
tags: ['analytics', 'remediation', 'phase history', 'reviews', 'usage', 'cost']
---

## Open the page

1. Select a project in the header.
2. Select **Analytics** in the sidebar. It is directly after **Reviews**.

The page shows the work of the selected project only. If the project is on a VM that is not available, the page shows the project banner instead of numbers.

## Choose the period, the track and the measure

- **Period**: select **Last 7 days**, **Last 30 days**, **Last 90 days** or **All time**. The default is **Last 30 days**. A period is whole days in UTC. **Last 7 days** is today and the 6 days before it.
- **Track**: use the **Track** selector in the header. Select **All tracks**, **Main** or one track. Analytics uses the same track choice as Chat, Board and Reviews. **All tracks** does not change that choice. If the selected track is removed, Analytics shows **Main** and saves **Main** as the choice.
- **Cost** or **Tokens**: this switch changes the charts, the epic list and the totals.

The address of the page keeps the track, the period, the tab, the measure, the filter, the status, the search and the open phase. So **Back** returns to the earlier view. It does not keep the ticked epics or the selected role. A change of project clears the address.

The line below the title gives the time of the last load, **Up to** a time in UTC. The page also loads again while it is open. Select **Refresh** to load it now.

## Read the quick view

The top card has three tabs. Each tab shows its key number, also when it is closed. A click on a part of a tab filters the epic list. A second click removes the filter.

### Total cost and tokens

The heading gives the number of finished epics, the estimated cost and the tokens. The cost and the tokens are all usage on the days of the period, also usage that is not on an epic.

- **Average per finished epic** is the whole cost of the finished epics, divided by their number. With no finished epic, there is no average.
- The first chart shows the cost or the tokens of each day, by role: **Planning**, **Building**, **Code review** and **Managing**. **Other** appears only when another role has usage.
- The second chart shows the epics finished on each day, with and without remediation.

For a period longer than 31 days, each column is one week. Point at a column, or move the focus to it, to see each role with its amount and share. Point at a color to see the models of that role. With the keyboard, press the up and down arrows. Select a column to list the epics finished on that day.

### Remediation

The tab compares the average finished epic **No remediation** and **Needed remediation**. Each bar shows the first delivery and the corrections. It also gives the average number of tasks of both groups. Select a group to list its epics.

### Coding models, per task

The table shows each coding model: **Accepted first time**, the cost or tokens per task, **Tasks done** and **Reopened later**. The coding model of a task is the model of the session that submitted the task first. The amount per task is an average, not the cost of one task. Task difficulty is not recorded, so compare with care. Select a model to list the epics that it worked on.

A line below the card gives the number of sessions with no price or an incomplete one. Their tokens still count.

## Read the reviews

The line below the quick view shows the recorded reviews, for example **Reviews: 4 decisions recorded · first-pass 2 of 3 phases**. The first number is the final reviews that got a decision. The second number is the phases that were approved at their first decision, out of the phases that got a first decision in the period.

Select the line to open the **Reviews** panel. It counts review requests by the time they were sent, not by the date of the epic. So a review in the period can belong to an older phase.

**Final review** is the code review of finished work.

| Number | What it counts |
| --- | --- |
| **Requests** | The review requests. |
| **Decisions** | The requests that got a decision: approved or changes requested. |
| **First-pass approvals** | The phases approved at their first decision. A later approval does not change this. |
| **Re-reviews** | The new reviews after changes were requested. |

**Open**, **Undelivered** and **Delivery not confirmed** appear only when there is such a request. Their meaning is in [Reviews of a phase](#reviews-of-a-phase).

**Findings** shows what the reviewers listed as required fixes: critical findings and defects. It does not count improvements or problems that the change did not cause.

| Number | What it counts |
| --- | --- |
| **Findings recorded** | The findings. **Critical** and **Defect** split them by severity. |
| **Fixed** / **Open** | A finding is open until a later decision approves the work or does not list the finding again. |
| **Not fixed at a re-review** | The findings that a later review listed again. They can be fixed by now, so this is not the number that is open. |
| **Changes requested with findings** | The decisions that asked for changes and listed findings, out of all decisions that asked for changes. |

Without recorded findings, the section shows **Not recorded**. It is not zero.

**Correction rounds** shows what happened after a decision. **Changes requested** is the number of decisions that sent the work back. The bars show how the work was corrected:

- **Remediation epic**: a remediation epic was created before the next review.
- **Direct fix**: the next review came without a new remediation epic.
- **Next review pending**: no new review was requested yet.

One decision on several phases can have more than one path, so the bars can add up to more than the total. **Approved after a return** is the number of returned phases that were approved later. Open it to see the time from the first return to the approval.

Select a number to see the phases behind it, then select a phase to open its history. When you close the history, the **Reviews** panel comes back.

The numbers come only from review requests and decisions that agents send with the review fields. DevChain does not read reviews from comments, messages or a move to Done.

## Use the epic list

The list holds the epics that were created or finished in the period. Each epic shows its whole cost, also from days outside the period. The list shows the largest epics first. Select **Sort by newest** to change the order. It shows 10 rows. Select **Show all** to see the rest.

- Select **All**, **No remediation**, **Needed remediation** or **Open**. A filter from the quick view appears as one more button. Select that button to remove the filter.
- Type in **Find by title or ID** to search the titles and the start of the IDs.
- Select a status in the **Status** filter.
- Select **Clear filters** to remove the filter, the status and the search.

Each row shows the title, the finish day, the remediations, the status and the track. The bar shows the first delivery and the corrections. **Tasks** counts the tasks. **Reviews** counts the review decisions. Point at a bar to see the amounts by role. Select the title to open the epic. Select the arrow at the end of the row to open its phase history.

A line below the list gives the usage of the period that is not on an epic in the list.

### Add up epics

- Select an epic to see it alone.
- Tick several epics to add them up.
- Use the box in the header to tick or clear all epics of the filtered list, also the rows that are not shown.

A change of the filter, the status or the search clears the ticks.

The **Totals** panel adds up the ticked epics. With no tick, it adds up the whole filtered list. It shows the total, the average per epic and the corrections.

- **By role**: select a role to see only its models. Select **All roles** to remove the choice.
- **Models used, by provider**: each provider has its total and share, and its models below it.
- The last line gives the share of the total that is exact.

## Open a phase

The phase history opens beside the list. Press **Escape** or select the close button to close it. The focus then goes back to the row. If the row is no longer in the list, the focus goes to the list heading.

While DevChain checks the project again, for example after a reconnect, the panel shows **Checking project…**. If the check fails, select **Retry** in the panel. You can close the panel during the check. The address of the page changes when the check is complete.

The top of the panel shows the remediations, the follow-ups, the elapsed time and the agent time.

- **Elapsed** is the clock time from creation to completion, to removal, or to now.
- **Agent time (estimate)** is a different number. For an epic that is on the Board, it includes its tasks and the linked remediation on the Board.
- **Agent time (estimate) at removal** is for an epic that was removed. It counts only this epic and its tasks.

### Timeline

The **Timeline** tab shows each event of the phase with its time in UTC. **Initial remediation** is the first remediation epic. **Follow-up remediation 1** and later are the next ones. **Task returned** means that a task went back to its worker before acceptance. **Task reopened** means that a task moved back from Done.

Select **Show evidence** to see the recorded changes behind an event. Each change shows its time, the status and the assignee before and after, who made the change with role and configured model, and the row ID.

### Reviews of a phase

The **Reviews** part is below the events in the **Timeline** tab. It shows each review request of the phase: who sent it, whether it was delivered, and the decision. A decision shows its round and how the work was corrected.

| State | Meaning |
| --- | --- |
| **Open** | A reviewer received the request. There is no decision yet. |
| **Decided** | The request got its decision. |
| **Superseded** | A newer request for the phase was delivered. The older one stays as history. |
| **Undelivered** | No reviewer received the request. |
| **Delivery not confirmed** | DevChain does not know if a reviewer received the request. |

- **Done after changes requested, approval not recorded**: the phase is done, but its last recorded decision asked for changes.
- **Completed without a recorded decision**: the phase is done, and no decision was recorded.

Select **Findings** under a decision to see the findings that the reviewer listed in that round. Each one shows its severity, its short name (for example `D1`), its state now and, for more than one, the number of rounds that listed it.

**Findings: Not recorded** means that the reviewer asked for changes and listed no finding.

### Task handoffs

The **Task handoffs** tab shows each submission of a task for review, in order. Each attempt shows its outcome, who submitted it, the configured model, who decided and the wait.

| Outcome | Meaning |
| --- | --- |
| **Accepted** | The task moved to Done. |
| **Returned** | The manager gave the task back to the worker. |
| **Transferred** | The manager gave the task to another agent. |
| **Ended** | The task was deleted or left review with no decision. |
| **Open** | No decision yet. |

### Usage

The **Usage** tab shows:

- the latest code review decision: approved, not approved or not recorded;
- **Usage of this epic**: **Whole epic**, **Exact part**, **Estimated part** and **Corrections**. These are the same amounts as in the epic list;
- **Agent time on corrections** for this phase and its remediations;
- **Sessions linked only to this phase**, with their usage by model;
- **Shared sessions**: they also worked on other phases. Their amounts are for the whole session.

In the tables and sessions:

- **Model** is the model that the provider reported. **Configured** is the model of the agent's settings. They can differ.
- **Evidence** tells how the model was found: **reported per request**, **selected for the turn**, **reported at shutdown** or **model not reported**.
- **Shared sessions** also worked on other phases. Select a phase ID to open that phase in **All tracks**.

### Create a remediation

Select **Create remediation** to open the Board form with the type **Remediation** and this epic as the original phase. The action is not available for an epic that was removed or that has no type.

The form keeps your text while the page refreshes and while DevChain checks the project again. If the VM of the project is not available for some time, the page shows the project banner; when the VM is available again, the form opens again with your text. If the epic is removed or moves to another track while the form is open, the form clears the original phase. Choose another phase, or select **Cancel**. While DevChain checks the project again, the form shows **Checking project…** and **Create** waits; if the check fails, select **Retry**. Each time the phase history refreshes, DevChain also checks the track of the form. If that track was removed, the form moves to **Main** with a notice and asks for the original phase again.

The text is removed when the epic is created, when you select **Cancel** or close the form, and when you select another project. DevChain does not save the text: a reload of the browser tab removes it.

When you select **Create**, DevChain sends the epic once, or shows why it did not send it. **Create** waits while the request runs, also if you leave the page and come back. While it runs, the title, description and tags are read-only; **Cancel** stays available. If you are offline, if DevChain checks the project, or if the VM is not available, the form shows the reason and sends nothing; select **Create** again later. DevChain never sends the epic later by itself. If the connection breaks after the request was sent, or the server or the VM connection fails while it handles the request, the form shows **The result of the last save is unknown. Check the Board before you save again.** Look for the epic on the Board before you select **Create** again.

## Sessions and coverage

Select **Sessions and coverage** beside **How it’s counted**. The panel shows the recorded sessions that started in the period:

- the date when collection started;
- the sessions by state: **Complete**, **Partial**, **Unavailable**, **In progress** and **Not linked to work**;
- the usage by model, with the cache columns;
- **Limits in this period**: one sentence for each recorded limit, with its number of sessions;
- **Agent time on corrections**: the estimated agent time of the phases created in the period, for the original work and for the remediations. It is not elapsed time;
- the list of sessions. Select **Load more** to see more of them.

## Estimates and recorded amounts

- An **estimated** cost is the recorded tokens at the list prices of the date that the page shows. It uses the current prices, also for old usage. **An estimate is not a bill.** A discount, a subscription or a price change makes the invoice differ.
- A **recorded** cost is the figure that the provider reported. The page shows it only when a provider reported one. It can cover less usage than the estimate. Recorded amounts, estimated amounts and native units are never added.
- **not priced** means that no price is known for the model. **incomplete** means that part of the usage is not in the amount. Neither is zero.

### How DevChain splits a shared session

A session records its totals, not the tokens of each epic. DevChain divides the totals by the agent time of the session on each epic. This assumes that a session uses tokens evenly over its active time.

A session that worked only on one epic counts there exactly. Each other amount is an estimate. A session with no agent time and one linked epic counts on that epic.

### What the average per finished epic means

The average divides the whole cost of the finished epics by their number. It is not the total of the period divided by the epics. It is also not the cost of one accepted phase: an epic counts when it is finished.

The page does not show the usage of one task, or usage from before session usage was recorded.

## How it's counted

Select **How it’s counted** to see the definitions, the collection start, the number of unclassified epics and the number of changes with missing details.

Analytics does not count these:

- a direct fix without an epic as a correction. Its usage is in the first delivery. **Correction rounds** in the **Reviews** panel shows it when the phase was reviewed again;
- findings that a reviewer did not list. A move to Done is a task outcome. It does not prove a review verdict or a fix;
- all members of a team that work at the same time. DevChain keeps the agent time of the longest one only.

## Gap labels

| Label | Meaning |
| --- | --- |
| **not priced** / **incomplete** | A model has no price, or part of the usage is not in the amount. It is not zero. When a part has no price, the page shows no percentages for that split. |
| **Unclassified** | The epic has no type and no remediation epic. Select **Show unclassified** to list these epics. An epic with no type counts as a Phase when it has a remediation epic. |
| **removed** / **removed from Board** | The epic was deleted. Its history stays. It has no title and no link, so the page shows its short ID. |
| **Collection started on …** | DevChain records history from this date. Earlier work is not counted. |
| **Not recorded** | DevChain has no record of this value, for example a review from before reviews were recorded. It is not zero. |
| **No activity recorded yet** | The project has no recorded history, review or session. |
| **No work in this period** | No epic was created or finished in the period, and no usage was recorded. Select **Show all time**. |
| **unknown** | The value was not recorded. It is not zero. |
| **not reported** | The provider did not report this value. It is not zero. |
| **incomplete: N rows have no value** | The sum counts only the known values. |
| **role not recorded** / **unassigned** | The change has no recorded role, or the epic had no assignee. |

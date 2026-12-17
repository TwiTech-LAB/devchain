---
title: 'Chat'
description: 'Work in tracks, communicate with agents and manage sessions'
slug: 'chat'
category: 'guides'
tags: ['tracks', 'chat', 'messaging', 'agents', 'workflow']
---

## Work in a track

Use a **track** to work on a feature while other agents continue in **Main**. Main contains the original agents, teams and epics. A track has its own Git branch and worktree (a separate folder for the files on that branch). DevChain copies the agents and teams from Main. The track starts with no epics.

### Create a track

If the project has no tracks, the web header hides the **Track** selector. You can still create a track in Chat.

1. In the Chat sidebar, select **+** beside the current track name or **All tracks**. With no active tracks, the bottom button reads **+ Create track**.
2. Enter a **Name** for the track.
3. Choose the **Base branch**. The default is the current branch in the project root.
4. Select **Create**. Chat switches to the new track. All copied agents are offline.

To start an agent, select it in the new track and choose **Launch Session**.

**Project Owner shortcuts.** In Main, right-click the Project Owner and select **Create track**. If the owner is offline, you can also select **Create track** beside **Launch Session**. Both shortcuts open the same dialog.

### Fork a live conversation

In web Chat, select **Main**. Open the agent’s terminal. Wait for the agent to finish its turn. The agent must own the live session. Its provider must support forks and have access to the conversation. Chat hides **Fork** for team members who are not leads.

Select **Fork** in the bar below the terminal.

- **Fork session** stops the current session after you confirm. The same agent starts a copy in the same folder. The original session stays in the session list.
- **Fork into new track** keeps the original session open. Only the copy of the selected agent starts in the new track.

To continue in a new track, follow these steps.

1. Select **Fork into new track**.
2. Enter a **Name** for the track.
3. Choose the **Base branch**. The default is the current branch in the project root.
4. Select **Fork into new track**. Chat opens the copied agent’s terminal.

The worktree starts at the selected branch’s latest commit. Main keeps its uncommitted changes and epics. Normal track setup can also copy ignored `.env*` files. The worktree gives the agent a separate working folder. An explicit path can still reach files in another folder.

You can use both terminals independently. DevChain sends no startup message and starts no extra turn. To return, select **Main** in **Track** or under **All tracks**. Select the original agent.

If the connection drops or DevChain keeps the track after an error, use **Retry** in the same dialog when available. This continues the same request. If the copied session stopped or changed, open the track from the sidebar to check its sessions.

### Before you run the code

- A new track has no installed dependencies. Install them in the track folder.
- Tracks share ports, databases and Docker names. Choose separate ports, databases and names if you run two copies of a service.
- Each project can have up to five worktrees in total. Tracks and worktree lanes count toward this limit.
- Presets apply only to Main.

### Move tracks with your project

**Commit your changes in each track first.** Connect moves tracks to the VM. Disconnect brings them back to this PC. Reset moves them through this PC to the new VM.

If a track blocks the move, DevChain shows its name and the reason. Open that track on the machine where you worked.

- Commit any remaining changes. Finish or abort an unfinished merge.
- Move any `.env*` file outside the track folder if it differs from the project copy or has no project copy.
- If the branch is wrong, save the current commit on a new branch. Switch back to the track branch.
- If the checkout is missing, select **Restore** in Chat.

Retry the move after you fix the problem. If the move finished with **Track warnings**, check the named track on the new machine. Use **Restore** there for a missing checkout.

### Switch tracks and check progress

In the web header, open **Track** beside **Project**. In Chat, the menu shows each track name and its full Git branch. Select **Main** or a track to see its agents and teams. Other sessions continue to run. The terminal dock and window title show the track name beside each agent copy.

Each browser tab remembers your choice for each project. For example, select an active track in Chat. The built-in Board shows its epics. The Reviews page shows changes in its checkout. Select **Main** to return to the project root. External boards and detail pages have no **Track** selector.

The Chat sidebar shows **Main** or the selected track name beside **Create track** (+) and **More actions** (⋯). Point to a shortened name to see the full name.

### Use the track menu

Open **More actions** (⋯) in the Chat sidebar. The first items depend on your selection.

- In **Main**, select **Agent presets**. Chat disables this item while it loads or applies presets, or if you have none. The dialog marks the active preset and lists missing provider configurations for unavailable presets. Select an available preset to apply it. If affected agents have active sessions, review the list before you confirm.
- On a **named track**, the menu offers **Merge into** followed by the base branch name, then **Remove track** when available. For instructions, see **Merge into the base branch** and **Remove a track or discard local changes** below.

Both menus show **Stop 1 session…** for one session or **Stop all N sessions…** for multiple sessions. **N** is the session count. **Chat help** comes last, below the separator.

A green dot and a count such as **3 online** show how many agents have a running session in your selection. The count excludes guests and agents in other tracks. If the count is zero or unknown, Chat hides it and disables **Stop all sessions…**.

1. Check the track name and the online count in the sidebar.
2. Open **More actions**. Select the matching action, for example **Stop 1 session…** or **Stop all 3 sessions…**.
3. Check the track name and session count in the dialog. Select **Terminate All** to stop those sessions or select **Cancel** to keep them running.

Sessions in other tracks continue to run. If some sessions fail to stop, Chat reports how many stopped and how many failed. You can launch stopped sessions again.

### Check Git details

When Git reports changes, a row below the track controls shows the nonzero counts. **Main** uses the branch in the project root, even if the project has no other tracks.

- **ahead** counts commits only on the current branch.
- **behind** counts commits only on the comparison branch.
- **file** or **files** counts files with uncommitted changes, including untracked files.

Select the row to see the Git details, including all three counts and any zeros. **Unavailable** means Git could not supply a count.

**Main.** The row shows only nonzero counts. Chat hides it if all counts are zero or unavailable, or if the status request fails. **Current branch** shows the branch name or **Detached HEAD**. **Compared with** shows the branch Git used for the commit counts. Without a comparison branch, the row can show only files.

For `main`, `master` or the default branch, Chat uses the configured remote branch. If none is configured, Chat looks for a branch with the same name on `origin`. For a feature branch, Chat prefers an upstream with a different branch name. Otherwise, it uses the project's default branch if Git can identify one.

Chat checks Main every 60 seconds while the tab is visible. It also checks when you return to the tab and after a track merge. Chat does not fetch from the remote. Counts for a remote branch reflect the last copy of that branch that Git has locally.

**Saved tracks.** Each track uses its base branch for comparison. The details show the configured **Track branch** and the **Base branch**. A dash in the row means the count is unavailable. Chat hides the row when all three counts are zero.

Chat also lists inactive tracks in the header. Select the affected track to see its status and recovery actions in the sidebar. If creation fails, check the track folder before you select **Retry**. If Git no longer recognizes the folder, move it to a safe location first. For an active track with a missing folder or incomplete setup, select **Restore**. Check **Saved track folders** for files you need.

### Switch or preview tracks

**All tracks** appears below the agents and guests. The number counts active tracks and excludes Main. With no active tracks, the row shows **All tracks (0)** and **+ Create track**. Once you have an active track, you can expand the list. Main comes first. The highlighted row shows your current track.

Select **All tracks** or press **Enter** or **Space** on the heading to expand or collapse the list. It starts collapsed. Chat remembers your choice for each project across page reloads until DevChain restarts. The list scrolls separately from the agents.

When the list is collapsed, the dots show parent epic totals by status and the robot shows how many agents are working. Both totals include Main and all active tracks.

- **Switch tracks.** Select the track name or its counts. Chat returns focus to **Track** in the header. Chat remembers the last agent you opened in each track and in Main in this browser. A link to an enabled agent opens that agent. If there is no saved choice or the saved agent was removed or disabled, Chat opens the owner or the first enabled agent. Use **Track** to return. Browser history does not record track changes in Chat.
- **Read the dots.** Select **Epics** for the color key. Each number counts top-level epics with that status, in Board order. Chat omits zero counts. Hover over a value such as **+2** to see the totals for the two hidden statuses. Counts include standalone epics, Backlog and Done. They exclude archived parents. Totals can exceed the current Board page because Chat reads all matching parents in the project.
- **Preview a track.** Select the arrow at the right of a row to see its parent epics without switching tracks. Each entry shows the title, status and assignee. **Unassigned** means no agent has the epic. **Unknown assignee** means Chat cannot identify the agent. For parents with tasks, the fraction shows completed tasks out of all direct tasks, including archived tasks. Press **Escape** to close the preview and return focus to the arrow.
- **Check activity.** The robot and count turn green when at least one agent is working. **Working** excludes guests and agents that are disabled, offline, idle or waiting for your answer. A zero means no agents are working. A dash means Chat lacks the data.

A track with no parent epics has no dots or preview arrow. In the epic column, **…** means Chat is loading data. A dash means the request failed. You can still switch tracks. Chat checks again when you return to the window and every minute, even when the section is collapsed.

<!-- [trackQueries.mainStatus](../../lib/tracks.ts) · [useChatSocket](../../hooks/useChatSocket.ts) · [ChatTrackPicker and MainTrackCounts](../../components/chat/ChatTrackPicker.tsx) · [ChatTrackStrip and TrackCounts](../../components/chat/ChatTrackStrip.tsx) · [OtherTrackAgents](../../components/chat/OtherTrackAgents.tsx) · [EpicPanel and ParentList](../../components/chat/TrackEpicProgress.tsx) · [useAgentConsoleUiState](../../hooks/useAgentConsoleUiState.ts) · [useChatTrack](../../hooks/chat/useChatTrack.ts) -->

### Find or create an epic on the Board

A Board link to a track or parent epic takes priority over your saved choice. A link to an active track also selects it for Chat and Reviews. If the track no longer exists, the Board shows **All tracks**.

On the built-in Board, select **All tracks** in the header to see epics from Main and all tracks together. Chat and Reviews keep your last choice. To open another track in Chat, select the track name beside the branch icon on an epic card, in a collapsed column, or in List view. Main epics have no track button.

Select a track name before you create an epic for that track. The agent picker offers agents from the same track. With **Main** or **All tracks** selected, new epics go to Main.

**Move a parent and its sub-epics**

1. On the parent card or row, select **Bulk edit parent and sub-epics**. Editing selected epics alone cannot move them.
2. Choose **Main** or an active track under **Track**. Check the preview for the destination and number of epics. Every row starts **Unassigned**, even if an agent has the same name in both tracks.
3. Optionally choose destination agents and edit statuses. Switching destinations clears your agent picks. Returning to the original track restores your original assignment draft. Status edits carry across track choices.
4. Select **Move to** followed by the destination name, or **Cancel** to discard the draft. The Board keeps its filter. If the group disappears from the source view, select the destination or **All tracks**.

A schedule or worktree lane linked to any member can keep the group in Main. Change or clear the schedule’s parent, or finish the lane work and remove the lane. If someone changes the group while you edit, refresh the Board and reopen the editor before retrying. A failed move leaves the group together.

### Merge into the base branch

**Warning.** If the base branch advances, DevChain can update the track and merge the combined code without another test run. To test that combination first, merge the base into the track yourself. Run the tests in the track before you continue.

1. Ask the agents to commit their changes in the track.
2. Check out the base branch in the project root.
3. In the Chat sidebar, open **More actions** for the selected track. Select **Merge into** followed by the base branch name, for example **Merge into main…**. Check the destination in the dialog.
4. Check the commit ID under **Reviewed track head** against the commit you tested.
5. Clear **Remove track after merge** if you want to keep the track. By default, DevChain stops the track sessions and removes the track after a successful merge.
6. Select **Merge into** followed by the base branch name to confirm.

**Nothing to merge** means the base already contains the track changes. The removal option also applies in this case. If the merge succeeds but removal fails, the changes stay on the base branch. Fix the removal problem before you select **Remove**.

### If the merge stops

- **Uncommitted files.** The track has local changes. Ask its agents to commit the listed files.
- **Unfinished merge.** Finish or abort the merge in the track before you try again. To ask the owner copy to continue the existing merge, send a conflict brief from this dialog. See **Send conflicts to the owner copy** below.
- **The track changed.** The commit ID changed after you opened the dialog. Select **Review current head**. Check the new commit before you confirm.
- **Wrong branch in the project root.** In the project root, check out the base branch that the dialog names.
- **Conflicts.** The base and the track contain incompatible changes. Use the file list to resolve them in the track, or send the list to the owner copy.
- **Local files at risk.** Git could overwrite local files, or DevChain cannot check a file name. Follow the instructions for the folder in the dialog. Move local files to a safe location. Delete only files marked **Safe to delete**. After the merge, copy back any personal settings you need.
- **Git could not preview the merge.** Read the Git error. Correct the cause before you try again.
- **Git could not update the track.** DevChain tries to abort the update. Check the Git errors and the track folder for an unfinished merge.
- **Uncommitted changes in the project root.** If the merge would overwrite local edits, commit or stash them in the project root on the branch named in the dialog. For **Merge into master**, that branch is `master`. Then retry the merge.
- **Git refused to fast-forward the project root.** Check the Git error and correct the problem in the project root. The track may already contain the base update. Review the track commit again before retrying.

### Send conflicts to the owner copy

1. In the merge dialog, review the conflicting files if listed. An unfinished merge may have no file list.
2. Select **Send to** with the name of the owner copy. DevChain can start its session to deliver the message.
3. Check whether DevChain queued or sent the message. Neither result means the agent resolved the conflicts.
4. Wait for the agent to resolve the conflicts, run the tests and commit the merge in the track.
5. Check the result before you try the merge again.

DevChain previews the track and base commits again when you send the brief. The message includes the checkout path, both branches and the files from that preview. The list can include files already resolved in the checkout. The owner checks the current merge before continuing. If the preview finds no conflicts, DevChain sends no message.

If the track has no owner copy, resolve the conflicts in the track yourself or ask another agent in the track.

### Remove a track or discard local changes

**Warning.** Removal stops track sessions and deletes the track folder, agents and teams. Git keeps the branch. DevChain moves the epics to Main and clears assignments to the deleted agents.

1. Save any local work you need.
2. In the Chat sidebar, open **More actions** for the selected track. Select **Remove track…**.
3. Check the track name. Select **Remove** to confirm.

If the folder uses a different branch or no branch, save the current commit on a new branch. Save any local changes before you switch back to the track branch. Try **Remove** again.

**Warning.** Discard permanently deletes uncommitted changes, unfinished merges and local environment files in the track folder.

DevChain blocks removal when the track has uncommitted files, an unfinished merge, or environment files that differ from the root or have no root copy. The dialog lists uncommitted files and environment files separately and hides empty lists. Cancel if you need to keep any of them. Otherwise, select **Discard and remove**.

---

## Deleting a project from the Projects page

On **Projects**, select the trash icon beside the project. Check the project name before choosing **Delete**. This stops running agents, removes the project’s track and lane folders and deletes its agents, epics and records. Git branches and saved track folders stay.

If the dialog stays open, review each track or lane by name. Select **Cancel** to save anything you need before trying again.

- Check the lists of uncommitted files and local environment files. A detached folder can also have staged files. DevChain cannot verify its checkout link, so deleting it can erase files beyond those listed.
- If deletion is blocked, fix the problem shown for that checkout first.
- Choose **Delete and discard** only if you can lose the listed work and the entire contents of any detached folders. If the list changes, review it again. If checkout state changed and nothing needs confirmation, choose **Delete** to retry.

---

## Chat sessions

DevChain's `/chat` page is the terminal/session console for communicating with AI agents and coordinating development work. It provides agent lifecycle controls, inline or floating terminals, live terminal input, session transcripts, and session history.

Agent-to-agent messages sent with `devchain_send_message` are routed to terminal sessions and reported through delivery status/diagnostics. `/chat` does not provide durable conversation or thread history. Mobile session Chat, its transcript/history views, and the notification Inbox remain separate retained surfaces.

## Understanding the Development Workflow

Before using Chat, make sure you understand the development flow provided by the template your project uses.

> If you're using the **teams-dev** template, review its workflow diagram at [templates/workflow-diagram](https://devchain.cc/templates/workflow-diagram.html).

DevChain is an **AI-driven system** — agents run the entire development flow and decide their next steps autonomously. The quality of results depends heavily on the LLMs you assign to key roles. Smarter models in planning and review roles lead to better outcomes.

Agents aren't perfect. They can occasionally drift from their instructions, forget context, or get stuck. Understanding the workflow helps you recognize when this happens and guide agents back on track. With a well-configured setup and attentive session management, this is rare.

---

## Insert a Custom Prompt

When an agent's terminal is open inline on the Chat page, select **Prompts** immediately before **Window** to search the active project's Custom prompts. You can also press the physical keyboard shortcut **Alt+Shift+P** while the inline terminal input is focused.

- The picker appears only for an eligible inline terminal. It is not available in detached/floating terminal windows.
- Only prompts classified as **Custom** are shown. Untyped prompts fall back to System and are excluded; global prompts are not included.
- Selecting a prompt inserts its full content at the current caret or replaces the selected text. It **never submits or sends automatically**—review or edit the inserted text, then send it explicitly.

On mobile, live editable chats expose the same **Prompts** action above the composer. Selection inserts into the message draft without sending. The live terminal viewport remains read-only and does not accept prompt text.

---

## Disable and Enable an Agent

Disable an agent to pause it for a while without deleting it. The agent stays on its team.

- Right-click a team member in the agent list and select **Disable**. The item is available for a team member that leads no team and is not the Project Owner.
- An agent that is known to be offline is disabled at once. In every other case a confirmation opens first: Disable stops a running session.
- A disabled agent shows as a dimmed row with a **Disabled** label, after the enabled agents. You cannot open or start it, and its context menu has only **Enable**.
- Other agents and automations do not see a disabled agent, and it gets no messages. Its epics stay assigned and wait until you enable it.
- If the team lead has a running session, it gets a short message when you disable or enable the agent.
- Select **Enable** to bring the agent back. Enable starts no session; start the agent when you need it.

---

## Team Status Dots

A folded team shows one dot per team member after the team name. An unfolded team shows no dots, because its rows are visible. The team lead has no dot, because the lead's row is always visible. A team with no lead shows a dot for each of its agents.

The dots are small, the same size as the live dot in the terminal header.

| Dot              | State                   | Meaning                                                                              |
| ---------------- | ----------------------- | ------------------------------------------------------------------------------------ |
| Amber diamond    | Waiting for your answer | The agent's session is open and asks you a question.                                 |
| Bright green     | Working                 | The agent's session is open and busy. The dot does not blink, so you see it at once. |
| Dark green       | Idle                    | The agent's session is open and idle.                                                |
| Hollow grey ring | Offline                 | The agent has no session.                                                            |

- Hover a dot to see the agent's name and state. For a working agent the tooltip also shows how long it has been busy.
- Click a dot to open that agent. The click does not fold or unfold the team.
- A short arc circles each working dot. To stop the arcs, right-click any team dot or the thin line to the left of the agents and select **Reduce motion**. You can also focus a dot and press **Shift+F10**. Both menus share this setting. It also reduces motion on the line. Clear the checkmark to restore motion.
- A disabled agent has no dot.
- Only Claude agents report a pending question. The amber dot can appear up to about 10 seconds after the question.

---

## Tips for Maintaining Automated Development

### Respect Agent Roles

Avoid asking agents to perform tasks outside their designated roles — don't ask a planner to write code or a coder to do research. Agents inherit your instructions and will change their behavior accordingly, which can disrupt the workflow.

### Manage Session Health

Avoid overextending agent sessions through repeated context compaction, especially with `Claude Code`. Agents tend to become less effective after multiple compaction cycles as accumulated context degrades. After completing large features, restart agents to refresh their context and restore full instruction adherence.

> DevChain detects when Claude reaches its context limit and runs compaction automatically to renew agent instructions. Make sure `auto-compact` is **disabled** in Claude Code's own settings — DevChain handles this for you.

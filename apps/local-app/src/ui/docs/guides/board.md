---
title: 'Board'
description: 'Choose an epic type, create a remediation and read the Remediates label'
slug: 'board'
category: 'guides'
tags: ['board', 'epics', 'type', 'remediation']
---

## Choose an epic type

A top-level epic has a **Type**. The type tells what the epic is for. Sub-epics have no type.

| Type | Use it for |
| --- | --- |
| **Phase** | A delivery epic that holds planned tasks. |
| **Remediation** | Work that corrects one original Phase or General epic. |
| **Backlog** | A container for out-of-scope items. |
| **General** | Other delivery work. |

An epic with no type shows as **Unclassified**. Older epics are unclassified until you set a type.

1. Open the **Create Epic** dialog.
2. Enter a **Title**. The title is required.
3. Keep **Parent** empty. The **Type** field shows only for a top-level epic.
4. Select a **Type**.
5. Select **Create**.

The Board card of a top-level epic shows its type as a badge.

To change the type of an existing epic, open the epic. Select a new value in its **Type** field. You can change between Phase, Backlog and General. You cannot change an epic to or from Remediation.

## Create a remediation

A remediation must name its original epic. The original epic must have the type **Phase** or **General** and be in the same track.

From the original epic:

1. Open the Phase or General epic.
2. Select **Create remediation**. The dialog opens with that epic as the source.
3. Enter a **Title** and select **Create**.

From the Board:

1. Open the **Create Epic** dialog.
2. Enter a **Title**. The title is required.
3. Keep **Parent** empty.
4. Set **Type** to **Remediation**.
5. In **Original phase (required)**, select the Phase or General epic. The list shows the epics of the track that the Board shows. When the Board shows **All tracks**, the new epic goes to **Main**, and the list shows the epics of Main.
6. Select **Create**.

DevChain links the remediation to the original epic. Its time counts there.

If the original epic is unclassified, set its type to **Phase** or **General** first.

## Read the Remediates label

A remediation shows **Remediates** and the title of its original epic. The original epic stays recorded, also when the link changes.

| Label | Meaning |
| --- | --- |
| **Remediates** *title* | The remediation is linked to its original epic. |
| **· link removed** | Someone removed the link. The remediation still names its original epic. |
| **· link changed** | The link now points to another epic. |
| **· deleted** | The original epic was deleted. The label shows its short ID. |

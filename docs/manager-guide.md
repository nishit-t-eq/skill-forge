# Manager guide

For managers who plan their team's training. L&D Admins and Super Admins see the same screens for the whole
company; Auditors see them without the buttons that change anything.

**Your team** is the people whose manager is set to you on Users & Roles. You see them and yourself. People who
report to one of your reports are not included. If someone is missing, ask an L&D Admin to set you as their manager.

## 1. The Weekly Matrix

**Weekly Matrix Grid** shows one working week (Monday to Friday) for each person on your team.

| Column | What it shows |
|---|---|
| Resource & Stack | name and tech stack |
| Reporting Manager | the person's manager |
| Model | Dedicated, Floating or Bench, as the resource system sends it |
| Monday to Friday | project hours, training blocks, public holidays, and the **Bench** hours left |
| Capacity / Bench | training and bench hours for the week, or **Fully Scheduled** when no bench time is left |

- **Bench time** is working time with no project. Training is only ever planned into bench time.
- A day marked **Over by 2h** has more booked than the person's working hours, usually because a project or holiday
  arrived after the training was planned. SkillForge does not move training by itself: re-plan it with the person.
- Working hours are 8 a day unless an admin set other hours for the person (for example Fridays off).
- **Move between weeks** with the arrows or the keyboard: Left and Right arrows change the week, `T` goes to this
  week, `/` jumps to the search box.
- **Filters**: tech stack or role, manager, status (All, Bench only, In progress, Overdue) and a name search.
- **Export** downloads the week on screen, with the same filters, as a CSV or Excel file.

## 2. Assign a bundle

A bundle is a set of courses that L&D prepared. Choose **Assign Bundle** in the toolbar.

1. Pick the **bundle** and the **employees** (only your team is listed).
2. Choose the **reason** (Bench, Skill gap, Mandatory, Onboarding or Custom) and the **priority**.
3. Set the **start date**, the **hours per day** (at most this many hours of training a day) and, if you want, a
   **due date**.
4. The drawer shows the **finish date per employee** before you confirm. SkillForge plans the required courses, in
   bundle order, into each person's bench time from the start date. Days with less than half an hour of bench time
   are skipped.
5. Confirm. The training blocks appear on the Weekly Matrix at once, and each person gets an email if email is on.

Good to know:
- The due date is a target. If the plan finishes later, you get a warning, but you can still assign.
- If someone has no bench time at all in the next 26 weeks, nothing is assigned and the message names them. Remove
  them, or pick a later start date.
- Assigning to someone outside your team is refused.

## 3. Course details

Select a training block on the Weekly Matrix to open **Course details** for that person and course. It shows:

- **Status**: not started, in progress, passed or not passed, with progress.
- **Attempts** (Quiz and Practice Test): each attempt with its score, passed or not, and whether it was submitted
  when time ran out.
- **Flashcards**: cards learned out of the total, sessions, answers and last activity.
- **Steps** (Guided Learning): each step with its status, the checkpoint tries with their scores, and the reflection
  the person wrote.
- **Certificate**: for a passed course that gives one, its status (Valid, Expired or Revoked), the dates,
  **Download PDF** and the **Verification page** anyone can open.

## 4. Attempts and attempt limits

A Quiz allows 3 attempts by default; a Practice Test has no limit unless L&D set one. When someone has used all their
attempts without passing, they cannot start another.

To give one person more (or fewer) attempts on one course:
1. In **Course details**, choose **Change attempt limit**.
2. Enter the new number (1 to 100) and a reason of at least 5 characters, for example "Network failure during the
   second attempt".
3. Check the summary (allowed attempts before and after, attempts used, your reason) and confirm with
   **Change limit**.

The person can start a new attempt at once. The change and your reason are recorded in the audit log.

## 5. Reports and exports

**Reports & Exports** shows your team only; people outside it do not appear.

| Report | Use it to |
|---|---|
| Employee progress | see each person's courses, progress, best score, attempts and overdue days |
| Bench utilization | see bench hours used for training, and who has bench time with nothing assigned |
| Course effectiveness | compare completion and pass rates across courses |
| Certificate register | list your team's certificates, including those expiring soon |

Each report has filters, a preview of the first 50 rows and **How the numbers are worked out**. **Download CSV** and
**Download Excel** give every matching row (up to 50,000). Every download is recorded in the audit log. More in the
[README](../README.md#features-reports-and-exports).

## 6. Email notices

When email is on (your server administrator turns it on), SkillForge sends:

| Email | To | When |
|---|---|---|
| New training assigned | the learner | when you assign a bundle |
| Training due soon | the learner | once, 1 to 3 days before the due date, if courses are unfinished |
| Training overdue | the learner, and a separate copy to you | once, the day after the due date |
| Certificate issued | the learner | when a certificate is issued |

- Choose **Notifications** at the top of the page to turn **Email me about my training** off or on. Your choice also
  covers the overdue copies about your team.
- People who turned email off still see everything in SkillForge.

More in the [README](../README.md#features-email-notifications).

## 7. Who may do what

The full list of roles and permissions is in the [permission matrix](permission-matrix.md).

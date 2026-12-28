# Manager guide

For managers who plan their team's training. L&D Admins and Super Admins see the same screens for the whole
company; Auditors see them without the buttons that change anything.

**Your team** is the people whose manager is set to you on the People screen. You see them and yourself. People who
report to one of your reports are not included. If someone is missing, ask an L&D Admin to set you as their manager.
When someone on your team leaves, ask an L&D Admin to deactivate them on the People screen: their open assignments
are cancelled ("Person left") and anyone who reported to them now reports to you. Their
certificates and results stay in your reports. The Manager role itself is given by an L&D Admin or a Super Admin.

## 1. The Weekly Matrix

**Weekly Matrix Grid** shows one working week (Monday to Friday) for each person on your team.

| Column | What it shows |
|---|---|
| Resource & Stack | name and tech stack |
| Reporting Manager | the person's manager |
| Model | Dedicated, Floating or Bench, as the resource system sends it. **Unassigned** people are listed only in a week or month where they have a project booking or planned training |
| Monday to Friday | project hours, training blocks, public holidays, and the **Bench** hours left |
| Capacity / Bench | training and bench hours for the week, or **Fully Scheduled** when no bench time is left |

- **Bench time** is working time with no project. Training is only ever planned into bench time.
- A day marked **Over by 2h** has more booked than the person's working hours, usually because a project or holiday
  arrived after the training was planned. SkillForge does not move training by itself: re-plan it with the person.
- Working hours are 8 a day unless an admin set other hours for the person (for example Fridays off).
- **Week or Month**: Month shows the same people by week, with work by project, training by course, bench, leave and
  holidays. Select a week to open it.
- **Move between weeks or months** with the arrows or the keyboard: Left and Right arrows change the week (or month),
  `T` goes to the current one, `/` jumps to the search box.
- **Filters**: tech stack or role, manager, course or bundle (type to search), a name search, and status: All, Bench
  only, In progress, Overdue, or **Flagged** (a test or hand-in of theirs is waiting in your review queue).
- **In progress** means training planned in the period that is not passed yet.
- **Show** hides work or learning blocks. The hours do not change: bench time always counts both.
- **Select a person's name** for their work and learning together: this week and the next eight, with projects, training
  and due dates, leave, tentative holds and the bench hours left.
- **Project work is read only.** It is changed in the resource tracker. "Work not loaded for this week" or "Not in the
  resource tracker" means the work is unknown, so the bench hours are only an upper limit. A banner tells you when
  the tracker is not connected or its data is old.
- **Export** (Week view) downloads the week on screen, with the same filters, as a CSV or Excel file.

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
- To move, reassign or cancel an assignment later, see [section 10](#10-fix-an-assignment-cancel-move-reassign).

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

Under the course name you find what you can do with the assignment (the same as on the Assignments page, see
[section 10](#10-fix-an-assignment-cancel-move-reassign)):
- **Open review**: the person's newest attempt in your review queue, if there is one.
- **Schedule hours**: new start date, due date or hours a day. SkillForge plans the open courses into bench time again.
- **Reassign**: give the bundle to someone else.
- **Mark complete**: L&D only, with a note.

Schedule hours, Reassign and Mark complete act on the whole bundle, not on one course.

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

## 5. Review flagged exam attempts

A **proctored** exam records how it was taken: leaving the window, leaving full screen, tries to copy or paste, a
second tab, answers given too fast. Each attempt gets an integrity score from 100 down. From 40 to 79 the result is
held **Under review**; below 40, or with a second tab, the attempt is **Voided**. Either way it comes to you if the
person is in your team, with an email **Attempt needs your review** (when email is on).

**Moved the exam to another browser** means the person chose **Continue here** to move a running exam from one
tab or browser to another, for example after closing the first browser. It costs a few points (5 each by default)
and replaces the second-tab event and the "network address or browser changed" event for the browser it moved
to, so a single honest switch costs only those few points. Many moves in
one attempt, or moves between different networks, are worth a conversation: a takeover could hide a second
person. The timeline shows when each move happened and from which browser.

**SCORM courses finished too fast** come here too. A SCORM course scores itself in the browser, so when it reports a
pass faster than the company minimum time (10 minutes unless L&D changed it), the pass is held **Under review**. The
queue shows the reason instead of an integrity score, for example "Finished in 3 min, under the company minimum of
10 min", and the person sees "Your result is being checked". Approve the pass if the time is believable (for
example they knew the material already or took the course before); confirm a fail if they clicked straight
through, so they take it again.

1. Open **Review** in the menu (the number on it is how many attempts wait for you) or the link in the email.
   **Waiting for me** lists your team's attempts with no decision yet. **Waiting 3+ days** marks the ones that have
   waited 3 working days: L&D Admins see those too and can decide instead of you. A long list comes in pages of 25:
   **Previous** and **Next** under the table, with the page and the number of items.
2. Open an attempt. Check:
   - the score against the pass mark, and the attempts used and allowed;
   - the integrity score and the table of what cost points (for a SCORM course: **Why it is here**, the time taken);
   - the timeline: when each event happened, and for how long;
   - whether the recorded history is complete and unchanged (if not, treat the events with care);
   - the answers.
   Talk to the person if something is unclear. **Download summary** gives a PDF of the result, the integrity details
   and the decisions, without the answers.
3. Choose an action and write a note of at least 10 characters saying what you checked and why:
   - **Approve pass** (only when the score reached the pass mark, or for a held SCORM pass): the course is passed and
     the certificate issued.
   - **Confirm fail**: the attempt fails and counts as used.
   - **Void and allow retake**: the attempt is voided. Tick **Give this attempt back** if it should not count
     against the attempts allowed, for example when a network problem caused the events.
   - **Add a note only**: nothing changes.
4. **Save decision**. The person sees the new status; while an attempt is under review they cannot start another.

After you decide, an L&D Admin can change the decision with their own note. You get an email when they do. If they
change an approved pass, the certificate is revoked; if they change it back to a pass, a new certificate is issued.
Every decision stays in the history on the review screen and in the audit log.

People who have no manager go to L&D at once. Auditors can read decided reviews but not decide.

If you are still taking the same course yourself (not started, in progress, or failed with attempts left), the
review screen hides the answers, correct options and model answers from you, and an L&D Admin decides at once.

**Keep in mind:** these checks discourage casual cheating in a normal web browser. They cannot see a second device,
another person in the room or notes on paper, and a recorded event can have an innocent cause, such as a slow network
or a laptop going to sleep. Treat the events as one piece of evidence, together with the answers and what the person
tells you.

## 6. Grade written work

Descriptive Exams and Homework are graded by a person (ADR-025). When someone in your team hands one in, you get an
email **Work ready to grade** (when email is on) and it appears under **Review**, filter **To grade**.

1. Open the attempt. For each question you see the answer and its word count, the **model answer** (open it under
   "Model answer"), and a table of rubric items with their keywords, the **draft** points the server suggests and
   a box for the **final points**. For Homework you also see the instructions and can download the handed-in files.
2. Read the answer and set the final points for every item (0 up to the item's points, in steps of 0.5). The total
   and percent update as you type; the pass mark is shown next to them.
3. Write **feedback** of at least 10 characters. The person sees it with their points per item.
4. If a proctored exam was also flagged for integrity, choose how to settle that in the same decision:
   **Accept: the grade decides**, **Fail for integrity**, or **Void the attempt** (tick **Give this attempt back**
   if it should not count against the limit).
5. **Save grade**. The result is the final points against the pass mark; passing issues the certificate if the course
   gives one. If the page reloads before you save, the points and feedback you typed come back (in the same browser
   tab), with a note and **Discard them** to start again from the saved values.

For Homework you can choose **Return for changes** instead: write what to change in the feedback box. The attempt
counts as used and shows as "Returned for changes"; the next attempt starts from the returned answer and files.

While work waits to be graded the person cannot start another attempt. L&D Admins grade work that has waited 3
working days and work of people without a manager, and can change a grade with their own feedback; you get an email
when they do, and a changed pass revokes the certificate. Use **Add a note** on the review screen for a note that
changes nothing. Auditors can read graded work but not grade. As with reviews, if you are still taking the same
course, the answers and model answers are hidden from you and an L&D Admin grades the work.

## 7. Reports and exports

**Reports & Exports** shows your team only; people outside it do not appear.

| Report | Use it to |
|---|---|
| Employee progress | see each person's courses, progress, best score, attempts and overdue days |
| Bench utilization | see bench hours used for training, and who has bench time with nothing assigned |
| Course effectiveness | compare completion and pass rates across courses |
| Certificate register | list your team's certificates, including those expiring soon |
| Integrity review | see your team's exam attempts that were flagged or voided, why, and what was decided (and how many working days it took) |
| Activity over time | follow your team's learning by day, week or month: active learners, attempts, completions, passes, certificates and hours |

Course effectiveness also shows the average time spent on each course and how often proctored attempts were flagged.
Your own attempts never appear in your reports.

Each report has filters, a preview of the first 50 rows and **How the numbers are worked out**. **Download CSV** and
**Download Excel** give every matching row (up to 50,000). **Download PDF** gives a file to read or print (up to 5,000
rows): wide reports show their main columns only, and the PDF says the full set is in CSV and Excel. Every download is
recorded in the audit log. More in the [README](../README.md#features-reports-and-exports).

**One person's record**: on **Assignments**, choose **Transcript** under the name of one of your direct reports for a
PDF of all their courses, with status, dates, scores, hours and certificate numbers. A score that is still waiting for
your review is left out.

## 8. Email notices

When email is on (your server administrator turns it on), SkillForge sends:

| Email | To | When |
|---|---|---|
| New training assigned | the learner | when you assign a bundle |
| Training dates or hours changed | the learner | 10 minutes after you change them; several changes in that time go in one email |
| Training cancelled | the learner | when you cancel an assignment or give it to someone else |
| Result after a review or grading | the learner | when you decide on an attempt, or grade or return written work: passed, not passed or try again |
| Training due soon | the learner | once, 1 to 3 days before the due date, if courses are unfinished |
| Training overdue | the learner, and a separate copy to you | once, the day after the due date |
| Certificate issued | the learner | when a certificate is issued |
| Attempt needs your review | you | when an exam attempt of someone in your team is held for review or voided |
| Work ready to grade | you | when someone in your team hands in a Descriptive Exam or Homework |
| A review decision was changed | you | when an L&D Admin changes your decision on an exam attempt |

- Choose **Notifications** at the top of the page to turn **Email me about my training** off or on. Your choice also
  covers the overdue copies about your team.
- People who turned email off still see everything in SkillForge.

More in the [README](../README.md#features-email-notifications).

## 9. Who may do what

The full list of roles and permissions is in the [permission matrix](permission-matrix.md).

## 10. Fix an assignment: cancel, move, reassign

**Assignments & Bundles** in the menu lists your team's assignments. It shows active ones first; use the
**Status** filter for completed, cancelled or overdue ones, and the other filters for a person, bundle, course,
manager, department or due dates. Each row has buttons for what you may do. You cannot change your own assignments.

- **Move it (Change dates)**: set a new **due date**, new **hours per day**, or a new **start date** if the person
  has not started yet. New hours or a new start re-plan the training still to do into the person's bench time, as
  when you assigned it. If it no longer fits in the next 26 weeks, nothing changes and the message says so: try more
  hours per day or a later start. A due date before the planned finish is allowed and shows as late.
- **Give it to someone else (Reassign)**: choose the person (only your team is listed), check the start, due date
  and hours, and write why. A new assignment is planned for them and they get the usual email; the old one is
  cancelled with your reason, and each row shows the link to the other.
- **Cancel it**: write the reason (it is kept with the assignment and in the audit log). Planned training from
  today on is removed from the Weekly Matrix and the courses not finished are closed. Passed courses and
  certificates stay. A cancelled assignment cannot be reopened: assign the bundle again if needed.
- **Mark complete** is for L&D Admins only, for example when the person did the same training elsewhere. Ask L&D.

When email is on, the person is emailed when you cancel, move or reassign an assignment. The email does not include
the reason you wrote, so tell them why yourself. When you reassign, it does not say who has the training now.

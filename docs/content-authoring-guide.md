# Content authoring guide

For L&D Admins (learning and development) who build training in **Content Studio**. Super Admins can do the same.
The short feature list is in the [README](../README.md#features-content-studio-module-types); this guide is the
step-by-step version.

Content Studio has five tabs: **Courses**, **Questions** (the question bank), **Asset Library** (files),
**Bundles** and **Archived / Deleted**.

The usual order of work:
1. Upload the files to the **Asset Library**.
2. Write questions in the **Questions** tab, if the course has a test or checkpoints.
3. Create the course, fill in its tabs, **Save changes**, then **Publish**.
4. Put published courses in a **bundle**. Managers assign bundles on the Weekly Matrix.

## 1. Files

**What you can upload**: PDF, Word (`.docx`), MP4 video, PNG, JPEG or WebP pictures, and Markdown text. Up to 250 MB
per file. SkillForge checks the file's contents, not its name, so a renamed file is refused.

- Drag files onto the Asset Library, or choose them. Three files upload at a time; the rest wait their turn.
- If you upload a file that is already in the library, SkillForge tells you and points to the earlier copy.
- **Word files** are downloaded by the learner, not shown in the page, so SkillForge cannot see how much was read.
  Upload a PDF version when reading must be tracked.
- **Used in** shows the courses that use a file. A file used by a published version can be deleted from the library,
  but it is never removed from the server while that version exists.

**Space**: the library shows how much space the company's files take, for example "12.4 GB of 50 GB used". When the
quota is reached, or the server's disk runs low, uploads are refused. Deleted files still count until the server
removes them, 30 days after deletion by default. Ask your server administrator for more space; the settings are
in the [operations runbook, section 13](operations-runbook.md#13-file-storage-limits-and-purge).

## 2. The question bank

Questions live in one bank and are reused by courses. Open **Questions** and choose **New question**.

| Field | What to enter |
|---|---|
| Type | Single choice, Multiple choice ("select every correct answer") or True or false |
| Question | The text the learner sees |
| Options | 2 to 8 options; mark the correct one (or, for multiple choice, every correct one) |
| Explanation | Shown with the correct answer, when the course allows it |
| Hint | Shown only in practice tests that allow hints |
| Points | 0.5 to 100, in steps of 0.5 |
| Difficulty | Easy, Medium or Hard |
| Tags | Up to 20 short words, used to filter the bank and to draw questions for a pool |

- **Preview** shows the question as the learner sees it.
- **Used by** lists the courses that use a question. Changing a question changes future versions only: a published
  version keeps its own copy of every question it uses.

## 3. Create a course

On **Courses**, choose **New course**, give a title (at least 3 characters) and pick the type. The type cannot be
changed later.

| Type | The learner | Passes when |
|---|---|---|
| Quiz | views the files, then takes a test | a test score reaches the pass mark |
| Practice Test | takes a test, with hints if you allow them | a test score reaches the pass mark |
| Flashcards | views any main files, then runs card sessions | the mastery share of cards is learned |
| Guided Learning | works through steps in order | every step is done |

Every type has a **Details** tab and a **Versions** tab. The other tabs depend on the type.

**Details** (all types): title, category, description, skill tags, **Estimated hours** and the certificate setting.
- **Estimated hours** (0.5 to 200, in half hours) is needed to publish. It is how much bench time the course takes
  when a manager assigns it, so make it realistic.

## 4. Quiz and Practice Test

**Content** tab: add files from the library. Each file is **Main** or **Extra**, and has a required viewing share
(0 to 100%). A Quiz learner must view the main files to their required share before the test opens. Up to 30 files.

**Test** tab:
- **Fixed list**: pick up to 200 questions and put them in order.
- **Pool draws**: each rule draws a number of questions (1 to 100) with the chosen tags and difficulty. Every attempt
  gets a fresh draw. Up to 20 rules. The bank needs enough matching questions, or publishing is refused.
- **Shuffle questions and options for each attempt** (on by default).
- **Allow hints** (Practice Test only).
- **Show correct answers and explanations**: Never, After each attempt (the Practice Test default) or After passing
  or the last attempt (the Quiz default).

**Settings** tab:
- **Pass mark (%)**: the score an attempt needs.
- **Allowed attempts**: 3 by default for a Quiz, no limit for a Practice Test. A manager or admin can change one
  person's limit later (see the [manager guide](manager-guide.md#4-attempts-and-attempt-limits)).
- **Time limit (minutes)**: 1 to 600, or empty for no limit. When time is up, the attempt is submitted with the
  answers saved so far.
- **Proctored** (Quiz only; a Practice Test is never proctored): makes the test an exam with integrity checks. See
  below.

### Proctored quizzes

Tick **Proctored** on the **Settings** tab for an exam whose result must be trustworthy, such as a compliance
test. A proctored course needs a test; publishing checks it.

What learners get:
- A check screen before they start: what is recorded, the pass mark, the time limit, the attempts left and a
  tick box **I understand and agree to the assessment rules**. The exam runs on a desktop or laptop only; phones
  and tablets are refused.
- The exam in full screen. Copy, paste, right-click and shortcuts such as print or save are turned off, and each
  try is recorded. Leaving the window or full screen, a second tab, and answers given too fast are recorded too.
- At the end, the status only: **Passed**, **Failed**, **Under review** (their manager will decide) or **Voided**.
  They never see the integrity score or the recorded events.

How the result is decided: each attempt starts at 100 integrity points and loses points for recorded events,
using the company's rules on **Exam Integrity Settings** (L&D Admins). 80 or more keeps the result; 40 to 79 holds
it for the person's manager to review; below 40, or a second tab, voids the attempt. A certificate is issued only
when the attempt passes, so for a held attempt it waits for the manager's decision. How managers decide is in the
[manager guide](manager-guide.md#5-review-flagged-exam-attempts).

Tips:
- Give enough time. The checks do not penalize slow answers, only answers far faster than usual.
- Tell people in advance that the exam is proctored and needs a desktop or laptop.
- The checks discourage casual cheating in a normal browser. They cannot see a second device, another person in the
  room, or notes on paper.

## 5. Flashcards

**Cards** tab. More detail in the [README](../README.md#features-content-studio-module-types).
- Add cards one by one (front up to 500 characters, back up to 1,000, an optional hint up to 300 and an optional
  picture), or choose **Paste many**: one card per line, front, a tab, back, and optionally a tab and a hint.
- Up to 200 cards. Set the **cards per session** (5 to 50, default 10) and the **mastery share** (50 to 100%,
  default 80%).
- A card is learned after two "Knew it" answers in a row. If the course also has main files, files count for 20%
  of the progress and cards for 80%.
- Publishing is refused while a card has an empty side.

## 6. Guided Learning

**Steps** tab. Up to 30 steps, each with a title. Steps open one at a time.
- **Reading or file**: Markdown text, or one file (video, PDF, Word or Markdown) with a required viewing share.
- **Checkpoint questions**: up to 20 questions from the bank and a pass mark (70% by default). Learners may try again
  as often as they need. They see their score and which questions were wrong, never the right answers.
- **Reflection**: a prompt and a minimum length (120 characters by default, up to 2,000). The answer is saved once
  and cannot be changed. Managers can read it in the course details.

## 7. Save, publish and versions

- **Save changes** keeps your draft. Learners never see a draft.
- **Publish** turns the draft into a new numbered version. If something is missing, a list says what to fix, for
  example "Enter the estimated hours (0.5 to 200)." or "Rule 1 draws 5 questions, but only 3 match."
- A published version never changes. People already assigned keep the version they were given; new assignments get
  the newest version.
- The **Versions** tab lists every version with a change summary (what changed since the version before) and lets
  you open an old one to read it.
- **Discard draft changes** throws the draft away and goes back to the published version.
- **Delete course** moves it to **Archived / Deleted**, where **Restore** brings it back. A restored course does not
  go back into the bundles it was taken out of. Details in the
  [README](../README.md#features-data-retention-and-restore).

## 8. Certificates

On **Details**, **Issue a certificate when passed** is on for a new Quiz and off for the other types. A Practice Test
cannot give one. **Valid for (months)** is 1 to 120, or empty for a certificate that never expires.

The setting is saved with each published version, so changing it affects people who start the new version. The
certificate is issued once, when the course is passed. L&D Admins and Super Admins can revoke one on the
**Certificates** page. More in the [README](../README.md#features-certificates).

## 9. Bundles and how training is scheduled

A bundle is the unit a manager assigns: a list of published courses in the order people take them.

- **New bundle**: a title (by convention it starts with a code, such as `SECURITY-MANDATORY`), a description and a
  target tech stack.
- Add courses in order; up to 50. Each course is **required** or **optional**. The editor shows the required and
  optional hours from each course's estimated hours.
- **Active assignments** shows who has the bundle now. Changing a bundle does not change assignments already made.

When a manager assigns the bundle, SkillForge plans the training into the person's **bench time** (working hours not
taken by projects), from the start date, up to the hours per day the manager chose:
- Required courses are planned in bundle order. A day can hold parts of two courses.
- Days with less than half an hour of bench time are skipped. Public holidays have no working hours.
- The search goes up to 26 weeks ahead. If someone has no bench time at all, the assignment is refused and names
  them.
- The due date is a target: a later finish date gives a warning, not a refusal.

So the estimated hours you set on each course decide how long the plan is.

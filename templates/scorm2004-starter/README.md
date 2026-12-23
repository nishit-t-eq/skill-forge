# Skill Forge SCORM 2004 starter

A complete SCORM 2004 4th Edition package: a five-question quiz that resumes where the learner left
off and reports the score, completion and pass or fail. The demo course "Git Fundamentals" is built
from it.

| File | What it is |
| --- | --- |
| `imsmanifest.xml` | The package description: one organization, one SCO (`index.html`). |
| `index.html`, `styles.css` | The page. Works in light and dark mode and with the keyboard. |
| `scorm-api-wrapper.js` | Finds the player's API object and keeps the session time. |
| `quiz-data.js` | The questions. The only file to change for a new quiz. |
| `quiz.schema.json` | The shape of `quiz-data.js`, for tools that generate quizzes. |
| `quiz.js` | The quiz engine. |

To make your own course: edit `quiz-data.js` (and the titles and identifiers in `imsmanifest.xml`),
then zip the **contents** of this folder (not the folder itself) and upload the ZIP in Content Studio:
create a course of type "SCORM package (2004 or 1.2)", open it, go to **Package** and choose **Upload package** (as in
the content authoring guide, section "SCORM packages").

Packages must load their own files with `<script>`, `<link>`, `<img>` and similar tags. Reading files
with `fetch` or `XMLHttpRequest` does not work in the Skill Forge player (see the content authoring
guide). See `docs/content-authoring-guide.md`, section "SCORM packages".

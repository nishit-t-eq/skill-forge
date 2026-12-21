/*
 * The quiz content. Follows quiz.schema.json, so a course generator can write this file and nothing else.
 * Each question: an id, the question text, the options, and the index of the correct option.
 */
window.SKILLFORGE_QUIZ = {
  "title": "Git Fundamentals",
  "passingScaled": 0.7,
  "questions": [
    {
      "id": "q1-commit",
      "text": "What does git commit do?",
      "options": ["Sends your changes to the server", "Records a snapshot of the staged changes in your local history", "Downloads changes from the server", "Deletes untracked files"],
      "correct": 1
    },
    {
      "id": "q2-stage",
      "text": "Which command stages the file notes.md for the next commit?",
      "options": ["git add notes.md", "git push notes.md", "git stage --remove notes.md", "git log notes.md"],
      "correct": 0
    },
    {
      "id": "q3-branch",
      "text": "What is a branch in Git?",
      "options": ["A copy of the whole repository on another server", "A movable pointer to a commit, used for a line of work", "A backup of deleted files", "A list of people who can push"],
      "correct": 1
    },
    {
      "id": "q4-pull",
      "text": "What does git pull do?",
      "options": ["Fetches changes from the remote and merges them into the current branch", "Uploads your commits to the remote", "Creates a new branch", "Shows the difference between two files"],
      "correct": 0
    },
    {
      "id": "q5-conflict",
      "text": "Git reports a merge conflict. What should you do?",
      "options": ["Delete the repository and clone it again", "Edit the conflicting files, keep the right lines, then add and commit them", "Run git push --force at once", "Ignore it; Git fixes it on the next commit"],
      "correct": 1
    }
  ]
};

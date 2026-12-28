# The same test without Docker

Does what [the Docker version](README.md) does: starts both apps, connected, with made-up people.

**Why it is safe**
- Your code folders are only read, never changed. Settings files (`.env`) in them are not used.
- Its MySQL account can touch only two test databases, `tracker_local` and `skillforge_local`.
- It gives the apps no email settings, so they send nothing. Unlike the Docker version, they are not cut off from the internet,
  and on a Mac or Ubuntu computer others on your network could reach the two apps' interfaces (made-up data only).
- Everything else it makes is in one folder, `.skillforge-local-test` in your home folder. One command removes it all.

## 1. Install (once)
**Windows.** The two apps talk over a kind of file that is not expected to work in Windows itself, so they run in Ubuntu
inside Windows. In PowerShell as administrator, then restart the computer and open **Ubuntu** from the Start menu:
```powershell
wsl --install -d Ubuntu-24.04
```
Type every command below in the Ubuntu window. XAMPP can stay installed; it is not used.

**Ubuntu (also inside Windows).** MySQL, Redis and Node.js 22:
```bash
sudo apt update && sudo apt install -y mysql-server redis-server curl
```
```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt install -y nodejs
```

**Mac**, with Homebrew:
```bash
brew install mysql@8.4 redis node@22 && brew link --force mysql@8.4 node@22 && brew services start mysql@8.4 && brew services start redis
```

Check. The first answer must start with `v22`, the second must be `PONG`:
```bash
node --version; redis-cli ping
```

## 2. Get the code, add the schema, prepare MySQL (once)
1. Put the three folders next to each other and add the schema file: [steps 2 and 3 of the Docker guide](README.md#2-get-the-code).
   On Windows you can do that in Windows as usual.
2. Go to the kit. A Windows folder such as `C:\work` is `/mnt/c/work` in Ubuntu:
   ```bash
   cd /mnt/c/work/skill-forge/local-test
   ```
3. Make the test account (on Mac: `mysql -u root < without-docker.sql`):
   ```bash
   sudo mysql < without-docker.sql
   ```

## 3. Start
```bash
node kit.mjs start
```
The first time takes several minutes. When it says `running`, it has shown the addresses and the password. Keep the window open.

In a second window, in the same folder:
```bash
node kit.mjs check
```
Every line should say `PASS`. Then open the resource tracker at http://localhost:3100 and SkillForge at
http://localhost:5180, and follow [Try it yourself](README.md#5-try-it-yourself). Skip its last step, the outage: it needs Docker.

## Everyday use
| To | Do |
|---|---|
| Stop, keep the data | `Ctrl+C` in the first window |
| Use newer code | `Ctrl+C`, `git pull` in the three folders, `node kit.mjs start` |
| Start again from nothing (also after changing the schema file) | `Ctrl+C`, `node kit.mjs remove`, `node kit.mjs start` |
| Remove everything it made | `Ctrl+C`, `node kit.mjs remove`. MySQL, Redis and the test account stay installed |

## When something goes wrong
| You see | Do this |
|---|---|
| `STOPPED: ...` | The line says what to do |
| `MySQL does not answer` | `sudo service mysql start`, and do step 2.3 |
| `Redis does not answer` | `sudo service redis-server start` |
| `... ended. Its log says why` | Open that log file; the last lines give the reason |
| MySQL was restarted and the tracker stopped working | `Ctrl+C`, then `node kit.mjs start` |
| `Port ... is in use` | Close the other program, or the kit's other window |
| A code folder is somewhere else | Give its place, for example `TRACKER_BACKEND_DIR=/mnt/c/other/resource_tracker_backend node kit.mjs start` (also `TRACKER_FRONTEND_DIR`) |

This is for testing on one computer only. For staging and production, also without Docker, follow the
[rollout plan](../docs/resource-tracker-rollout.md).

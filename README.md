# DevNight: Night Shift

AI agents take GitHub issues, fix them in a temporary clone, test, scan with SonarQube,
open a pull request for a human to approve (never merged), and write a morning report.

## Run it (Node 22+, git)

1. `npm run setup`
2. Copy `backend/.env.example` to `backend/.env` and fill it in. Never commit it.
3. Install the `tirion` and `sonar-scanner` command line tools.
4. `npm start`, then open http://127.0.0.1:5000

`npm run check` runs the tests.

## GitHub and sandbox

Token (fine-grained, sandbox repo only): Contents read/write, Pull requests read/write, Issues read.

Push the files in `sandbox/` as the first commit of the empty sandbox repository:

    git clone https://github.com/rimjhim5962/devnight-sandbox.git
    # copy the three files from sandbox/ into the clone, then:
    git add . && git commit -m "Initial calculator" && git push -u origin HEAD

`add` has a deliberate bug for Issue #1.

## SonarQube Cloud

Set SONARQUBE_URL, SONARQUBE_TOKEN, SONARQUBE_PROJECT_KEY and SONAR_ORGANIZATION.
Turn off Automatic Analysis for the project, or the scanner run is rejected.
The pull request is opened only if the quality gate is OK.

## Crash-safe demo

Start a night shift, press Ctrl+C while a step is running, then `npm start` again.
It resumes from the last saved step. State and logs are in `runs/<session>/`.

## Verified and not verified

Verified here: automated tests; a kill-and-resume run with a real git clone and real tests
(AI edit, SonarQube and GitHub were stand-ins); the dashboard loading in a browser.

Not verified: live Gemini, Tirion (including its command flags), SonarQube, GitHub write and
pull request; a six-hour session; Windows.

## Limitations

- Tests of AI-written code run on your machine. Secrets are removed from their environment,
  but they can still read files. Use a throwaway VM or container for untrusted repositories.
- One repository (from `.env`) and one night shift at a time.
- Checkpoints are files, not SQLite.
- It fixes issues only. It does not label issues, update packages or repair flaky tests.

---
date: 2026-12-22
fixed-by: https://github.com/Menteion/Mente/pull/285
area: policy
missed-by: 'The review of the run test that starts every script a required job starts, by its path and through a link: it held that each start says something, and nothing asked whose code the start runs. Its list held site/build.mjs, which no pattern of GATE_FILES gives an owner, so a change could edit it, and what it imports, without the code owner, and ci.yml''s Documentation job, which judges the change, ran it outside the sandbox before its later lines. The design page of B1 then stated that the job runs none of the change''s code; its check found the start. main held it from bc5a7be1.'
guard: node test "every script a required job starts runs its main through a link to the workspace as by its path, and says something"
---

The run test now refuses to start a script of the repository unless GATE_FILES gives an owner to it
and to every module it imports, and plants the start of site/build.mjs, by the repository's path and
through the link. The start itself moved to `site/site.test.mjs`, which the site's own build job
runs, a job that runs the change's code anyway; `LINKED_ELSEWHERE` names that job and its line, and
the run test fails when no required job runs it, or when a start is in neither list.

The class is code of the change run in a job whose later lines judge the change. For a job under
the gate shell no line runs unlisted: it stands in `NO_CHANGE_CODE`, whose scripts and what they
import the policy holds to the owner, or every line after it needs an entry of `AFTER_CHANGE_CODE`
(`.github/scripts/policy/gate-shell.mjs`). That a listed line's reason is true is held by review: the
reason of `npm ci` was not, since a file of the root with no owner chose what it installs
([`root-file-chose-the-documentation-tools`](root-file-chose-the-documentation-tools.md)). What a
listed script starts as a process of its own, and a file it looks up by itself below the root, are
outside the reading too, and are held by review only.

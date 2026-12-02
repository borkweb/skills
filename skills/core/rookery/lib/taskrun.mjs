// taskrun.mjs — `tasks run`: claim a task, run argv with no shell, renew at one third of the lease, then complete or fail.
import { spawn } from 'node:child_process';
import { fail } from './errors.mjs';
import { storeBuffer } from './files.mjs';
import { claimReady, claimTask, completeTask, failTask, releaseTask, renewTask } from './tasks.mjs';
import { cut, MAX_FILE_BYTES } from './util.mjs';

// Returns the exit code of rookery. Writes nothing after a lost claim.
export async function runTask(ctx, { id, ready, lease, labels, from, argv }) {
  const claim = ready ? claimReady(ctx, { channel: ready, labels, from, lease }) : claimTask(ctx, id, { lease });
  const taskId = claim.message.id;
  const creds = { epoch: claim.epoch, token: claim.token };
  const child = spawn(argv[0], argv.slice(1), { env: ctx.env, stdio: ['ignore', 'pipe', 'pipe'] });
  const chunks = [];
  let size = 0;
  let tooBig = false;
  const take = (to) => (buf) => {
    to.write(buf);
    size += buf.length;
    if (size > MAX_FILE_BYTES) { tooBig = true; child.kill('SIGKILL'); } else chunks.push(buf);
  };
  child.stdout.on('data', take(process.stdout));
  child.stderr.on('data', take(process.stderr));

  let lost = false;
  let signalled = null;
  const timer = setInterval(() => {
    try { renewTask(ctx, taskId, { ...creds, lease: claim.leaseMs }); } catch (e) {
      if (e.code === 'claim_lost' || e.code === 'task_finished') { lost = true; clearInterval(timer); child.kill('SIGTERM'); }
    }
  }, Math.max(100, Math.floor(claim.leaseMs / 3)));
  const onSignal = (name, code) => () => { signalled = code; child.kill('SIGTERM'); void name; };
  const sigint = onSignal('SIGINT', 130);
  const sigterm = onSignal('SIGTERM', 143);
  process.on('SIGINT', sigint);
  process.on('SIGTERM', sigterm);

  const exit = await new Promise((done) => {
    child.on('error', (e) => done({ code: 127, error: e }));
    child.on('close', (code, signal) => done({ code: code ?? (signal ? 128 + (signal === 'SIGTERM' ? 15 : 9) : 1) }));
  });
  clearInterval(timer);
  process.off('SIGINT', sigint);
  process.off('SIGTERM', sigterm);

  if (lost) fail('claim_lost', `the claim on ${taskId} was lost while the command ran`, 'claim it again');
  if (signalled) { try { releaseTask(ctx, taskId, creds); } catch { /* the claim may have lapsed */ } return signalled; }
  // Neither path may leave the task claimed until the lease runs out: a command that never ran gives the claim back, and a
  // command whose output cannot be kept fails the task with the reason.
  if (tooBig) {
    try { failTask(ctx, taskId, `output over 25 MB: ${cut(argv.join(' '), 200)}`, { creds }); } catch { /* the claim may have lapsed */ }
    fail('proof_too_large', 'the command output is over 25 MB', 'write a smaller output');
  }
  if (exit.error) {
    try { releaseTask(ctx, taskId, creds); } catch { /* the claim may have lapsed */ }
    fail('usage', `cannot run ${JSON.stringify(cut(argv[0], 60))}: ${exit.error.code ?? exit.error.message}`);
  }
  const output = Buffer.concat(chunks);
  const att = storeBuffer(ctx.store.home, output, 'command-output.txt');
  const command = argv.join(' ');
  if (exit.code === 0) {
    const item = { kind: 'command', summary: `ran ${cut(command, 120)}, exit 0`, command, exitCode: 0, output: output.toString('utf8').slice(-4000), outputFile: att, verified: true };
    completeTask(ctx, taskId, { text: `Completed by ${cut(command, 120)}.`, items: [item], attachments: [att], ...creds });
  } else {
    failTask(ctx, taskId, `exit ${exit.code}: ${cut(command, 200)}`, { creds });
  }
  return exit.code;
}

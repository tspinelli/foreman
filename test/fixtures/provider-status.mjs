import { existsSync } from 'node:fs';

const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('1.0.0'); process.exit(0); }
if (args.includes('status')) {
  const signedOut = args.find(arg => arg.startsWith('--signed-out-file='));
  if (signedOut && existsSync(signedOut.slice('--signed-out-file='.length))) process.exit(1);
  console.log(args.includes('auth') ? '{"authMethod":"claude.ai"}' : 'Logged in using ChatGPT');
  process.exit(0);
}
if (args.includes('Reply with OK')) { console.log('OK'); process.exit(0); }

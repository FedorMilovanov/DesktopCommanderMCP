import { once } from 'node:events';

const MiB = 1024 * 1024;
const lineCount = 52;

setTimeout(async () => {
  try {
    for (let i = 0; i < lineCount; i++) {
      const prefix = `LINE-${String(i).padStart(3, '0')}:`;
      const line = prefix + 'x'.repeat(MiB - prefix.length - 1) + '\n';
      if (!process.stdout.write(line)) await once(process.stdout, 'drain');
    }

    if (!process.stdout.write('POST-RESOLVE-HIGH-VOLUME-END\n')) {
      await once(process.stdout, 'drain');
    }
    process.stderr.write('POST-RESOLVE-HIGH-VOLUME-STDERR\n');
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}, 800);

import { once } from 'node:events';

const MiB = 1024 * 1024;
const preludeCount = 5;
const postResolveLineCount = 48;

async function writeMiBLine(stream, prefix) {
  const line = prefix + 'x'.repeat(MiB - prefix.length - 1) + '\n';
  if (!stream.write(line)) await once(stream, 'drain');
}

// Five MiB before the initial start_process wait resolves. The test reads
// these lines first; the later 48 MiB forces eviction across that read cursor.
for (let i = 0; i < preludeCount; i++) {
  const prefix = `PRE-RESOLVE-${String(i).padStart(3, '0')}:`;
  await writeMiBLine(process.stdout, prefix);
}

setTimeout(async () => {
  try {
    for (let i = 0; i < postResolveLineCount; i++) {
      const prefix = `POST-RESOLVE-${String(i).padStart(3, '0')}:`;
      await writeMiBLine(process.stdout, prefix);
    }

    if (!process.stdout.write('POST-RESOLVE-HIGH-VOLUME-END\n')) {
      await once(process.stdout, 'drain');
    }
    if (!process.stderr.write('POST-RESOLVE-HIGH-VOLUME-STDERR\n')) {
      await once(process.stderr, 'drain');
    }
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}, 1500);
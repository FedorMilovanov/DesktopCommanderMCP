const id = process.argv[2];
process.stdout.write(`> ${id}\n`);
setInterval(() => {
  process.stdout.write(`OUT-${id}\n`);
  process.stderr.write(`ERR-${id}\n`);
}, 10);
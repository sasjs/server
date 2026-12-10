// Test-only Node process, NOT SAS and not a JavaScript execution runtime.
// The real session controller passes SAS launch flags; this fixture only uses
// -work and exchanges a deliberately tiny JSON-line protocol over stdin.
const fs = require('fs')
const path = require('path')
const readline = require('readline')

const args = process.argv.slice(2)
const work = args[args.indexOf('-work') + 1]
if (!work || !args.includes('-autoexec') || !args.includes('-stdio')) {
  throw new Error('missing expected line-mode launch arguments')
}
fs.writeFileSync(path.join(work, 'stand-in.pid'), String(process.pid))
let count = 0
process.stdout.write(`stand-in-ready ${process.pid}\n`)
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line)
  if (message.action === 'record') {
    count += 1
    process.stderr.write(`stand-in-log ${message.value}\n`)
    fs.appendFileSync(path.join(work, 'webout.txt'), `out:${message.value}✓\n`)
    process.stdout.write(
      `stand-in-record ${process.pid} ${count} ${message.value}\n`
    )
  } else if (message.action === 'exit') {
    fs.appendFileSync(path.join(work, 'webout.txt'), 'out:final\n')
    process.exit(0)
  }
})

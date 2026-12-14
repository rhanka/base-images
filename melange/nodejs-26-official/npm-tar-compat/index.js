'use strict'
// npm-tar-compat: the tar 7 call shapes that npm 11 uses, over tar 8 (rhanka/base-images).
//
// npm 11 vendors tar 7, which has High advisories fixed only in tar >= 8.0.2. tar 8 keeps the
// command names but drops the Node.js stream API. Installed by melange/nodejs-26-official.yaml as
// npm's node_modules/tar, with the unmodified tar 8 from the npm registry nested under it
// (node_modules/tar/node_modules/tar). Every byte of tar parsing and writing is tar 8; this file
// only adapts the call shapes. Callers in npm 11.21 (the only ones, checked when bumping npm):
//   pacote/lib/fetcher.js          tarball.pipe(tar.x(opt)), waits for 'end' or 'error'
//   pacote/lib/dir.js              tar.c(opt, files).on('error').pipe(stream)
//   libnpmdiff/lib/tarball.js      tar.c(opt, files).concat()
//   libnpmdiff/lib/untar.js        tar.list({ filter }).on('error').end(buffer), entry.concat() in filter
//   lib/utils/tar.js               tar.t({ onentry }).end(buffer), synchronous
//   lib/commands/stage/download.js tar.t({ onentry }).end(buffer), entry.on('data'/'end'), synchronous
//   node-gyp/lib/install.js        await tar.extract({ file }), pipeline(body, tar.extract(opt))
// Node.js standard library only.
const { EventEmitter } = require('node:events')
const { PassThrough, Readable, Writable } = require('node:stream')
const tar = require('tar') // tar 8, resolved from ./node_modules/tar

const hasFile = (opt) => !!(opt && (opt.file || opt.f))
const hasInput = (opt) => !!(opt && opt.input)

// extract without file/input: a writable stream. 'end' is emitted once every entry is on disk,
// then 'finish' and 'close'; a tar 8 failure destroys the stream with that error.
function extract (opt = {}, files) {
  if (hasFile(opt) || hasInput(opt)) return tar.extract(opt, files)
  const feed = new PassThrough()
  let done
  const sink = new Writable({
    write (chunk, _enc, cb) {
      if (feed.write(chunk)) cb()
      else feed.once('drain', () => cb())
    },
    final (cb) {
      feed.end()
      done.then(() => cb(), cb)
    },
    destroy (err, cb) {
      feed.destroy()
      cb(err)
    },
  })
  done = tar.extract({ ...opt, input: feed }, files)
  done.then(() => sink.emit('end'), (err) => sink.destroy(err))
  return sink
}

// create without file: a Node.js Readable (pipe, events) with tar 7's concat().
function create (opt = {}, files) {
  if (hasFile(opt)) return tar.create(opt, files)
  const out = Readable.fromWeb(tar.create(opt, files))
  out.concat = () => new Promise((resolve, reject) => {
    const chunks = []
    out.on('data', (c) => chunks.push(c))
    out.on('end', () => resolve(Buffer.concat(chunks)))
    out.on('error', reject)
  })
  return out
}

// tar 7 entry surface on a tar 8 ReadEntrySync: concat(), resume(), on('data'|'end').
// Data listeners get the whole body once the caller's callback has returned.
function legacyEntry (entry) {
  const listeners = { data: [], end: [] }
  entry.on = (ev, fn) => {
    if (listeners[ev]) listeners[ev].push(fn)
    return entry
  }
  entry.once = entry.on
  entry.resume = () => entry
  entry.concat = () => Promise.resolve(Buffer.from(entry.bytes()))
  const flush = () => {
    if (!listeners.data.length && !listeners.end.length) return
    const body = Buffer.from(entry.bytes())
    if (body.length) for (const fn of listeners.data) fn(body)
    for (const fn of listeners.end) fn()
  }
  return { entry, flush }
}

// list without file/input: an emitter with write()/end(buffer) that lists synchronously on end(),
// as tar 7 did for a buffer. filter and onentry run per entry, in archive order.
function list (opt = {}, files) {
  if (hasFile(opt) || hasInput(opt)) return tar.list(opt, files)
  const { filter, onentry, onReadEntry, onEntry, ...rest } = opt
  const user = onEntry || onReadEntry || onentry
  const chunks = []
  const parser = new EventEmitter()
  parser.write = (chunk) => {
    chunks.push(Buffer.from(chunk))
    return true
  }
  parser.end = (chunk) => {
    if (chunk) parser.write(chunk)
    try {
      tar.listSync({
        ...rest,
        input: Buffer.concat(chunks),
        onEntry: (raw) => {
          const { entry, flush } = legacyEntry(raw)
          if (filter && !filter(entry.path, entry)) return
          if (user) user(entry)
          flush()
        },
      }, files)
    } catch (err) {
      if (parser.listenerCount('error')) parser.emit('error', err)
      else throw err
      return parser
    }
    parser.emit('end')
    parser.emit('close')
    return parser
  }
  return parser
}

module.exports = {
  ...tar,
  extract,
  x: extract,
  create,
  c: create,
  list,
  t: list,
}

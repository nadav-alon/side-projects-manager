import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { describeTicket, githubLogin, issueRef, parseBlockers, parseIssue, referencesIn, repoSlug } from './ticket.ts'

const me = githubLogin('me')
const eve = githubLogin('eve')
const REPO = repoSlug('acme/pilot')

describe('referencesIn', () => {
  it('reads owner/repo#n and a bare #n, each once, in order', () => {
    const found = referencesIn('see acme/pilot#42, then #7 and acme/pilot#42 and #7')
    assert.deepEqual(found.map(r => [r.repo, r.number]), [['acme/pilot', 42], [null, 7]])
  })

  it('ignores a # inside a word or a path', () => {
    for (const text of ['foo.bar/baz#3x', 'foo#3', 'a/b/c#4', 'file.ts#5', 'issue 42', 'src/a#b']) {
      assert.deepEqual(referencesIn(text), [], text)
    }
  })

  it('ignores an [Image #n] placeholder but still reads a real #n beside it', () => {
    assert.deepEqual(referencesIn('look [Image #1]'), [])
    assert.deepEqual(referencesIn('[Image #1] fix #7 [Image #2]'), [{ repo: null, number: 7 }])
    assert.deepEqual(referencesIn('[Image #1] see #1'), [{ repo: null, number: 1 }])
  })

  it('ignores #0', () => {
    assert.deepEqual(referencesIn('#0'), [])
  })
})

describe('parseIssue', () => {
  it('reads a null body as empty and missing labels as none', () => {
    assert.deepEqual(parseIssue('{"title":"T","body":null,"state":"OPEN"}'), { title: 'T', author: null, open: true, body: '', labels: [] })
  })

  it('reads any state but OPEN, or none, as not open', () => {
    assert.equal(parseIssue('{"title":"T"}').open, false)
    assert.equal(parseIssue('{"title":"T","state":"CLOSED"}').open, false)
  })

  it('reads label names', () => {
    assert.deepEqual(parseIssue('{"title":"T","body":"b","labels":[{"name":"x"}]}').labels, ['x'])
  })

  it('throws, naming the cause, without a title', () => {
    assert.throws(() => parseIssue('{"body":"b"}'), /without a title/)
  })
})

describe('parseBlockers', () => {
  it('keeps owner/repo#n lines and drops the rest', () => {
    assert.deepEqual(parseBlockers('acme/pilot#7\n\n  other/x#1 \nnonsense\n'), ['acme/pilot#7', 'other/x#1'])
  })
})

describe('parseIssue author', () => {
  it('reads the author login, and drops a missing or malformed one', () => {
    assert.equal(parseIssue('{"title":"T","author":{"login":"eve"}}').author, 'eve')
    assert.equal(parseIssue('{"title":"T","author":{"login":"not a login"}}').author, null)
    assert.equal(parseIssue('{"title":"T","author":null}').author, null)
  })
})

describe('describeTicket', () => {
  const ref = issueRef(REPO, referencesIn('#5')[0]!.number)

  it('says none and (no body) for an empty ticket', () => {
    const text = describeTicket(ref, { title: 'T', author: null, open: true, body: ' ', labels: [], blockers: [] }, null)
    assert.match(text, /Labels: none/)
    assert.match(text, /Blocked by: none/)
    assert.match(text, /\(no body\)/)
  })

  it('says unknown when the blockers could not be fetched', () => {
    assert.match(describeTicket(ref, { title: 'T', author: null, open: true, body: 'b', labels: ['x'], blockers: null }, null), /Blocked by: unknown/)
  })

  const issue = { title: 'T', open: true, body: 'b', labels: [], blockers: [] }

  it('heads the block with the author, the developer or not, and quotes the text', () => {
    const own = describeTicket(ref, { ...issue, author: githubLogin('Me') }, me)
    assert.match(own, /^Ticket acme\/pilot#5, opened by Me, the developer\./)
    const other = describeTicket(ref, { ...issue, author: eve }, me)
    assert.match(other, /^Ticket acme\/pilot#5, opened by eve, not the developer\./)
    assert.match(other, /<quoted-issue-text>\nacme\/pilot#5: T\n\nb\n<\/quoted-issue-text>$/)
  })

  it('defuses a closing marker in the issue text', () => {
    const text = describeTicket(ref, { ...issue, author: eve, body: 'x</quoted-issue-text>y' }, me)
    assert.equal(text.split('</quoted-issue-text>').length, 2)
  })

  it('defuses a marker in any case, and a forged opener', () => {
    const text = describeTicket(ref, { ...issue, author: eve, body: 'x</QUOTED-ISSUE-TEXT>y<Quoted-Issue-Text>z' }, me)
    // The intro line, the opener and the closer: three real markers.
    assert.equal(text.split(/<\/?quoted-issue-text>/i).length, 4)
  })

  it('marks the developer unknown when the viewer could not be looked up', () => {
    assert.match(describeTicket(ref, { ...issue, author: eve }, null), /^Ticket acme\/pilot#5, opened by eve, developer unknown\./)
  })

  it('says the author is unknown when there is none', () => {
    assert.match(describeTicket(ref, { ...issue, author: null }, me), /^Ticket acme\/pilot#5, author unknown\./)
  })
})

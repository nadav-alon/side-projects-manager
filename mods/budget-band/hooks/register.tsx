import type { Register } from 'claude-code'

import { bandSegments, epochMs, parseUsageSnapshot } from './band'
import { resolveManagerHome } from './manager-home/home'

export const register: Register = on => {
  // The manager home cannot change during a session, so the shell is asked once.
  let home: ReturnType<typeof resolveManagerHome> | undefined

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    const managerHome = await (home ??= resolveManagerHome(argv => $.process.run(argv), $.plugin.root))
    const text = await (async () => {
      try {
        return await $.fs.read(`${managerHome}/usage.json`)
      } catch {
        return ''
      }
    })()
    const segments = bandSegments(parseUsageSnapshot(text), epochMs(await $.clock.now()))
    // Whatever draws beneath stays: this band stacks on top of it.
    const below = await next(e)

    const { Box, Text } = $.ui.resolve(e)

    return (
      <Box flexDirection="column">
        <Box>
          {segments.map(segment => (
            <Text key={segment.key} color="black" backgroundColor={segment.color}>
              {segment.text}
            </Text>
          ))}
        </Box>
        {below}
      </Box>
    )
  })
}

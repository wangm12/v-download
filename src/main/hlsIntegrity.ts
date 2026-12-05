export const HLS_INCOMPLETE_ERROR = 'The HLS download is incomplete because a media segment could not be retrieved. Retry the download.'

/** FFmpeg can exit successfully after skipping an exhausted segment. It also probes unselected renditions. */
export class HlsSegmentIntegrity {
  private readonly skippedPlaylists = new Map<string, Set<number>>()
  private readonly playlistsByStream = new Map<string, number>()
  private readonly mappedStreams = new Set<string>()

  observe(line: string): void {
    if (line.includes('failed too many times, skipping')) {
      const skipped = line.match(/Segment \d+ of playlist (\d+) failed too many times, skipping/i)
      if (!skipped) return
      const input = line.match(/\[in#(\d+)\/hls\b/)?.[1] ?? ''
      const playlists = this.skippedPlaylists.get(input) ?? new Set<number>()
      playlists.add(Number(skipped[1]))
      this.skippedPlaylists.set(input, playlists)
    } else if (line.trimStart().startsWith('Stream #')) {
      // The HLS demuxer reports each input stream's playlist as its hexadecimal ID.
      const info = line.match(/^\s*Stream #(\d+:\d+)\[(0x[\da-f]+)\]/i)
      if (info && !this.playlistsByStream.has(info[1]!)) this.playlistsByStream.set(info[1]!, Number(info[2]))
      const mapping = line.match(/^\s*Stream #(\d+:\d+)(?:\([^)]*\))? -> /)
      if (mapping) this.mappedStreams.add(mapping[1]!)
    }
  }

  get hasSkippedSelectedSegment(): boolean {
    for (const [input, skipped] of this.skippedPlaylists) {
      const mapped = [...this.mappedStreams].filter((key) => !input || key.startsWith(input + ':'))
      if (!mapped.length || mapped.some((key) => !this.playlistsByStream.has(key) || skipped.has(this.playlistsByStream.get(key)!))) return true
    }
    return false
  }
}

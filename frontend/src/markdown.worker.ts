import { compileMarkdown, type Result } from './markdown'

self.onmessage = ({ data }: MessageEvent<{ text: string; path: string }>) => {
  let result: Result
  try {
    result = { parts: compileMarkdown(data.text, data.path) }
  } catch {
    result = { error: 'Markdown preview unavailable for a large or complex document.' }
  }
  self.postMessage(result)
}

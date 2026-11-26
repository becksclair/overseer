// Renders text to an audio file with any installed system voice, including Siri voices, which
// `say -v` cannot select. Used by scripts/voice-selftest.ts. Run it with the `swift` interpreter:
// a compiled copy is not shown Siri voices.
// Usage: swift speak-with-voice.swift <voice identifier> <output file> <text>
import AVFoundation

let arguments = CommandLine.arguments
guard arguments.count == 4 else {
  fputs("usage: speak-with-voice <voice identifier> <output file> <text>\n", stderr)
  exit(2)
}
guard let voice = AVSpeechSynthesisVoice(identifier: arguments[1]) else {
  fputs("no installed voice \(arguments[1])\n", stderr)
  exit(1)
}
let utterance = AVSpeechUtterance(string: arguments[3])
utterance.voice = voice
let synthesizer = AVSpeechSynthesizer()
var file: AVAudioFile?
var finished = false
var failure: Error?
synthesizer.write(utterance) { buffer in
  guard let pcm = buffer as? AVAudioPCMBuffer else { return }
  if pcm.frameLength == 0 {
    finished = true
    return
  }
  do {
    if file == nil {
      file = try AVAudioFile(
        forWriting: URL(fileURLWithPath: arguments[2]), settings: pcm.format.settings,
        commonFormat: pcm.format.commonFormat, interleaved: pcm.format.isInterleaved)
    }
    try file!.write(from: pcm)
  } catch {
    failure = error
    finished = true
  }
}
// The synthesizer delivers its buffers on the main run loop.
let deadline = Date().addingTimeInterval(60)
while !finished && Date() < deadline { RunLoop.main.run(until: Date().addingTimeInterval(0.05)) }
file = nil  // Closing the file writes its header.
if let failure {
  fputs("\(failure)\n", stderr)
  exit(1)
}
if !finished {
  fputs("timed out\n", stderr)
  exit(1)
}

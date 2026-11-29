// Tekent het app-icoon (1024x1024 PNG): donker afgerond vlak met een tv-emoji.
import AppKit
let size = 1024.0
let img = NSImage(size: NSSize(width: size, height: size))
img.lockFocus()
let rect = NSRect(x: 100, y: 100, width: size - 200, height: size - 200)
let path = NSBezierPath(roundedRect: rect, xRadius: 180, yRadius: 180)
NSGradient(starting: NSColor(calibratedRed: 0.12, green: 0.16, blue: 0.26, alpha: 1),
           ending: NSColor(calibratedRed: 0.05, green: 0.06, blue: 0.09, alpha: 1))!.draw(in: path, angle: -90)
let s = NSAttributedString(string: "📺", attributes: [.font: NSFont.systemFont(ofSize: 520)])
let b = s.size()
s.draw(at: NSPoint(x: (size - b.width) / 2, y: (size - b.height) / 2 - 10))
img.unlockFocus()
let rep = NSBitmapImageRep(data: img.tiffRepresentation!)!
try! rep.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: CommandLine.arguments[1]))

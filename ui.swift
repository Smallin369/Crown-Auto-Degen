import AppKit

// MARK: - palette

enum C {
    static let bg = hex("#0A0D12")
    static let card = hex("#10151E")
    static let border = hex("#1D2735")
    static let field = hex("#0B1017")
    static let text = hex("#E9EFF6")
    static let muted = hex("#7E8B9C")
    static let accent = hex("#34D399")
    static let accentHover = hex("#4ADE80")
    static let warn = hex("#FBBF24")
    static let danger = hex("#F87171")
    static let fieldHover = hex("#18202C")
}

func hex(_ h: String, _ alpha: CGFloat = 1) -> NSColor {
    var s = h.replacingOccurrences(of: "#", with: "")
    if s.count == 3 { s = s.map { "\($0)\($0)" }.joined() }
    let n = UInt64(s, radix: 16) ?? 0
    return NSColor(srgbRed: CGFloat((n >> 16) & 0xff) / 255, green: CGFloat((n >> 8) & 0xff) / 255, blue: CGFloat(n & 0xff) / 255, alpha: alpha)
}

func textWidth(_ t: String, font: NSFont, kern: CGFloat = 0) -> CGFloat {
    let base = (t as NSString).size(withAttributes: [.font: font]).width
    let extra = kern * CGFloat(max(0, t.count - 1))
    return ceil(base + extra) + 4
}

func lineHeight(_ font: NSFont) -> CGFloat {
    ceil(font.ascender - font.descender + font.leading) + 2
}

func lbl(_ text: String, size: CGFloat = 12, color: NSColor = C.text, bold: Bool = false, mono: Bool = false) -> NSTextField {
    let l = NSTextField(labelWithString: text)
    l.font = mono ? NSFont.monospacedSystemFont(ofSize: size, weight: bold ? .semibold : .regular) : NSFont.systemFont(ofSize: size, weight: bold ? .semibold : .regular)
    l.textColor = color
    l.lineBreakMode = .byTruncatingTail
    return l
}

// MARK: - field

final class Field: NSView {
    let tf = NSTextField()
    private var editingObs: [NSObjectProtocol] = []
    override var isFlipped: Bool { true }

    init(_ ph: String, mono: Bool = false) {
        super.init(frame: .zero)
        wantsLayer = true
        layer?.backgroundColor = C.field.cgColor
        layer?.cornerRadius = 8
        layer?.borderWidth = 1
        layer?.borderColor = C.border.cgColor
        layer?.masksToBounds = true

        let f = mono ? NSFont.monospacedSystemFont(ofSize: 12, weight: .regular) : NSFont.systemFont(ofSize: 13)
        tf.isBordered = false
        tf.isBezeled = false
        tf.drawsBackground = false
        tf.backgroundColor = .clear
        tf.textColor = C.text
        tf.font = f
        tf.focusRingType = .none
        tf.cell?.usesSingleLineMode = true
        tf.cell?.isScrollable = true
        tf.placeholderAttributedString = NSAttributedString(string: ph, attributes: [.foregroundColor: C.muted, .font: f])
        addSubview(tf)

        let c = NotificationCenter.default
        editingObs.append(c.addObserver(forName: NSControl.textDidBeginEditingNotification, object: tf, queue: .main) { [weak self] _ in
            self?.layer?.borderColor = C.accent.withAlphaComponent(0.8).cgColor
        })
        editingObs.append(c.addObserver(forName: NSControl.textDidEndEditingNotification, object: tf, queue: .main) { [weak self] _ in
            self?.layer?.borderColor = C.border.cgColor
        })
    }
    required init?(coder: NSCoder) { fatalError() }

    deinit { editingObs.forEach { NotificationCenter.default.removeObserver($0) } }

    var stringValue: String {
        get { tf.stringValue }
        set { tf.stringValue = newValue }
    }
    var font: NSFont? {
        get { tf.font }
        set { tf.font = newValue }
    }
    var inner: NSTextField { tf }
    private var dimmed = false
    func setDimmed(_ dim: Bool) {
        dimmed = dim
        tf.isEnabled = !dim
        alphaValue = dim ? 0.42 : 1.0
    }
    override func mouseDown(with event: NSEvent) {
        window?.makeFirstResponder(tf)
    }
    override func layout() {
        let h = lineHeight(tf.font ?? NSFont.systemFont(ofSize: 13))
        tf.frame = NSRect(x: 10, y: round((bounds.height - h) / 2), width: max(10, bounds.width - 20), height: h)
    }
}

final class HoverButton: NSButton {
    var normalBG: NSColor = C.field
    var hoverBG: NSColor = C.fieldHover
    var gradColors: [NSColor]? = nil
    var grad: CAGradientLayer?
    private var tracking: NSTrackingArea?
    override func layout() {
        super.layout()
        grad?.frame = bounds
    }
    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let t = tracking { removeTrackingArea(t) }
        let t = NSTrackingArea(rect: bounds, options: [.mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect], owner: self, userInfo: nil)
        addTrackingArea(t); tracking = t
    }
    override func mouseEntered(with event: NSEvent) {
        if gradColors != nil {
            CATransaction.begin(); CATransaction.setAnimationDuration(0.15)
            grad?.colors = (gradColors ?? []).map { ($0.blended(withFraction: 0.18, of: .white) ?? $0).cgColor }
            CATransaction.commit()
        } else { layer?.backgroundColor = hoverBG.cgColor }
    }
    override func mouseExited(with event: NSEvent) {
        if gradColors != nil {
            CATransaction.begin(); CATransaction.setAnimationDuration(0.15)
            grad?.colors = (gradColors ?? []).map { $0.cgColor }
            CATransaction.commit()
        } else { layer?.backgroundColor = normalBG.cgColor }
    }
}

func makeButton(_ title: String, bg: NSColor, fg: NSColor, border: NSColor? = nil, target: AnyObject? = nil, action: Selector? = nil) -> NSButton {
    let b = HoverButton(title: title, target: target, action: action)
    b.isBordered = false
    b.wantsLayer = true
    b.layer?.backgroundColor = bg.cgColor
    b.layer?.cornerRadius = 9
    b.normalBG = bg
    b.hoverBG = (bg == C.accent) ? C.accentHover : ((bg == C.field) ? C.fieldHover : bg)
    if bg == C.accent {
        let g = CAGradientLayer()
        g.colors = [hex("#4ADE80").cgColor, hex("#10B981").cgColor]
        g.startPoint = CGPoint(x: 0, y: 0.5); g.endPoint = CGPoint(x: 1, y: 0.5)
        g.cornerRadius = 9
        b.layer?.backgroundColor = NSColor.clear.cgColor
        b.layer?.insertSublayer(g, at: 0)
        b.grad = g
        b.gradColors = [hex("#4ADE80"), hex("#10B981")]
        b.layer?.cornerRadius = 9
        b.layer?.masksToBounds = true
    }
    if let bd = border { b.layer?.borderWidth = 1; b.layer?.borderColor = bd.cgColor }
    b.attributedTitle = NSAttributedString(string: title, attributes: [.font: NSFont.systemFont(ofSize: 12.5, weight: .semibold), .foregroundColor: fg])
    return b
}

/// iOS-style toggle switch with an inline label (same .state API as a checkbox, so it slots in anywhere)
final class Toggle: NSButton {
    var labelText: String = ""
    override var isFlipped: Bool { true }
    convenience init(_ title: String) {
        self.init(frame: .zero)
        self.labelText = title
        self.isBordered = false
        self.title = ""
        setButtonType(.momentaryChange)
    }
    override var state: NSControl.StateValue { didSet { needsDisplay = true } }
    override func draw(_ dirtyRect: NSRect) {
        let f = NSFont.systemFont(ofSize: 12, weight: .medium)
        let th = lineHeight(f)
        NSAttributedString(string: labelText, attributes: [.font: f, .foregroundColor: (state == .on ? C.text : C.muted)]).draw(at: NSPoint(x: 0, y: round((bounds.height - th) / 2)))
        let sw: CGFloat = 34, sh: CGFloat = 18
        let sx = bounds.width - sw, sy = round((bounds.height - sh) / 2)
        let track = NSBezierPath(roundedRect: NSRect(x: sx, y: sy, width: sw, height: sh), xRadius: sh / 2, yRadius: sh / 2)
        (state == .on ? C.accent : hex("#243040")).setFill()
        track.fill()
        let kd = sh - 4
        let kx = state == .on ? sx + sw - kd - 2 : sx + 2
        NSColor.white.setFill()
        NSBezierPath(ovalIn: NSRect(x: kx, y: sy + 2, width: kd, height: kd)).fill()
    }
    override func mouseDown(with event: NSEvent) {
        state = (state == .on) ? .off : .on
        if let a = action { sendAction(a, to: target) }
    }
    override var intrinsicContentSize: NSSize { NSSize(width: 150, height: 20) }
}

func makeCheck(_ title: String, target: AnyObject?, action: Selector?) -> NSButton {
    let t = Toggle(title)
    t.target = target
    t.action = action
    return t
}

// MARK: - card + scroll box

final class Card: NSView {
    let titleL: NSTextField
    let subL: NSTextField?
    let titleText: String
    let dotV = NSView()
    let contentTop: CGFloat = 38
    override var isFlipped: Bool { true }

    init(_ title: String, subtitle: String? = nil, accent: NSColor = C.accent) {
        titleText = title.uppercased()
        titleL = NSTextField(labelWithString: titleText)
        titleL.attributedStringValue = NSAttributedString(string: titleText, attributes: [.font: NSFont.systemFont(ofSize: 10.5, weight: .bold), .foregroundColor: accent, .kern: 1.4])
        titleL.drawsBackground = false
        titleL.isBordered = false
        subL = subtitle.map { lbl($0, size: 10.5, color: C.muted) }
        super.init(frame: .zero)
        wantsLayer = true
        layer?.backgroundColor = C.card.cgColor
        layer?.cornerRadius = 14
        layer?.borderWidth = 1
        layer?.borderColor = accent.withAlphaComponent(0.22).cgColor
        dotV.wantsLayer = true
        dotV.layer?.backgroundColor = accent.cgColor
        dotV.layer?.cornerRadius = 3
        addSubview(dotV)
        addSubview(titleL)
        if let s = subL { addSubview(s) }
    }
    required init?(coder: NSCoder) { fatalError() }
    override func layout() {
        dotV.frame = NSRect(x: 14, y: 16, width: 6, height: 6)
        let tf = NSFont.systemFont(ofSize: 10.5, weight: .bold)
        let tw = textWidth(titleText, font: tf, kern: 1.4) + 2
        titleL.frame = NSRect(x: 26, y: 12, width: tw, height: 15)
        if let s = subL, let sf = s.font {
            let sx = 26 + tw + 10
            let rem = bounds.width - sx - 14
            s.frame = NSRect(x: sx, y: 12 + (15 - lineHeight(sf)) / 2, width: max(10, rem), height: lineHeight(sf))
        }
    }
}

final class ScrollBox: NSScrollView {
    let tv: NSTextView
    init(mono: Bool = true) {
        tv = NSTextView()
        super.init(frame: .zero)
        hasVerticalScroller = true
        autohidesScrollers = true
        drawsBackground = true
        backgroundColor = C.field
        wantsLayer = true
        layer?.cornerRadius = 8
        layer?.borderWidth = 1
        layer?.borderColor = C.border.cgColor
        layer?.masksToBounds = true
        contentView.drawsBackground = false
        documentView = tv
        tv.isRichText = false
        tv.drawsBackground = false
        tv.textColor = C.text
        tv.font = NSFont.monospacedSystemFont(ofSize: 11, weight: .regular)
        tv.textContainerInset = NSSize(width: 8, height: 8)
        tv.isAutomaticQuoteSubstitutionEnabled = false
        tv.isAutomaticDashSubstitutionEnabled = false
        tv.isEditable = true
        tv.isSelectable = true
        tv.isVerticallyResizable = true
        tv.isHorizontallyResizable = false
        tv.autoresizingMask = [.width]
        tv.minSize = NSSize(width: 0, height: 0)
        tv.maxSize = NSSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
        if let tc = tv.textContainer {
            tc.widthTracksTextView = true
            tc.heightTracksTextView = false
            tc.containerSize = NSSize(width: 100, height: CGFloat.greatestFiniteMagnitude)
        }
    }
    required init?(coder: NSCoder) { fatalError() }

    override func layout() {
        super.layout()
        syncDocSize()
    }

    func syncDocSize() {
        let w = max(bounds.width, 10)
        if abs(tv.frame.width - w) > 0.5 || tv.frame.width < 1 {
            tv.frame = NSRect(x: 0, y: 0, width: w, height: max(bounds.height, 10))
        }
        var h = bounds.height
        if let lm = tv.layoutManager, let tc = tv.textContainer {
            lm.ensureLayout(for: tc)
            let used = lm.usedRect(for: tc)
            h = max(bounds.height, ceil(used.height + tv.textContainerInset.height * 2) + 6)
        }
        if abs(tv.frame.height - h) > 0.5 {
            tv.frame = NSRect(x: 0, y: 0, width: w, height: h)
        }
    }

    func append(_ attr: NSAttributedString, scroll: Bool = true) {
        tv.textStorage?.append(attr)
        syncDocSize()
        if scroll {
            let len = (tv.string as NSString).length
            tv.scrollRangeToVisible(NSRange(location: len, length: 0))
        }
    }
}

// MARK: - session row

final class SessionRow: NSView {
    let emailL: NSTextField
    let statusL: NSTextField
    let linkField: Field
    let sendBtn: NSButton
    var showLink = false { didSet { linkField.isHidden = !showLink; sendBtn.isHidden = !showLink; needsLayout = true } }
    override var isFlipped: Bool { true }

    init(email: String, idx: Int, target: AnyObject, action: Selector) {
        emailL = lbl(email, size: 12, color: C.text, mono: true)
        statusL = lbl("queued", size: 11.5, color: C.muted)
        linkField = Field("paste verification link…")
        sendBtn = makeButton("Send link", bg: C.accent, fg: hex("#052E16"), target: target, action: action)
        sendBtn.tag = idx
        super.init(frame: .zero)
        wantsLayer = true
        layer?.backgroundColor = C.field.cgColor
        layer?.cornerRadius = 8
        linkField.isHidden = true
        sendBtn.isHidden = true
        addSubview(emailL); addSubview(statusL); addSubview(linkField); addSubview(sendBtn)
    }
    required init?(coder: NSCoder) { fatalError() }
    override func layout() {
        let W = bounds.width
        let eh = lineHeight(emailL.font!)
        let sh = lineHeight(statusL.font!)
        emailL.frame = NSRect(x: 12, y: (bounds.height - eh) / 2, width: 220, height: eh)
        statusL.frame = NSRect(x: 244, y: (bounds.height - sh) / 2, width: 180, height: sh)
        if showLink {
            let bx = W - 100
            linkField.frame = NSRect(x: 432, y: 0, width: max(80, bx - 432 - 8), height: 26)
            sendBtn.frame = NSRect(x: bx, y: 1, width: 88, height: 24)
        }
    }
}

final class SessionRun {
    let email: String
    let idx: Int
    var row: SessionRow!
    var proc: Process?
    var stdin: FileHandle?
    var cardDeclinedReal = false
    var hasPurchased = false
    var counted = false
    var rebuyTimer: Timer?
    var rebuyAt: TimeInterval?
    var buffer = ""
    var topupSC: Double = 0        // SC this account topped up (parsed from [topup] / [done] lines)
    var isDone = false             // card declined after a purchase -> automation has no control over it any more
    init(email: String, idx: Int) { self.email = email; self.idx = idx }
}

// MARK: - canvas (manual layout, no auto-layout)

final class Canvas: NSView {
    override var isFlipped: Bool { true }
    override func draw(_ dirtyRect: NSRect) {
        if let g = NSGradient(starting: hex("#0E141D"), ending: hex("#07090D")) { g.draw(in: bounds, angle: -90) } else { C.bg.setFill(); bounds.fill() }
        // soft emerald glow at the top-left
        if let g2 = NSGradient(starting: C.accent.withAlphaComponent(0.07), ending: C.accent.withAlphaComponent(0)) { g2.draw(in: NSRect(x: 0, y: 0, width: 520, height: 220), relativeCenterPosition: .init(x: 0.2, y: 0.1)) }
        // thin divider under the header
        C.border.setFill()
        NSRect(x: 18, y: 44, width: bounds.width - 36, height: 1).fill()
    }

    let headerTitle = lbl("CrownCoins", size: 19, color: C.text, bold: true)
    let headerDot = lbl("●", size: 10, color: C.accent)
    let headerSub = lbl("control", size: 12.5, color: C.muted)
    let proxyBadge = lbl("proxies  —", size: 11, color: C.muted)
    let bannerBg = NSView()
    let bannerL = lbl("●  IDLE", size: 11, color: C.muted, bold: true)
    let scLabel = lbl("SC 0.00", size: 11.5, color: hex("#FACC15"), bold: true)
    var bannerKind = "idle"

    let detailsCard = Card("Details", accent: hex("#60A5FA"))
    let proxiesCard = Card("Proxies", subtitle: "host:port:user:pass", accent: hex("#A78BFA"))
    let cardsCard = Card("Cards", subtitle: "number|exp|cvv|street|city|state|zip", accent: hex("#FBBF24"))
    let emailsCard = Card("Emails", subtitle: "one per line — paste links when asked", accent: hex("#F472B6"))
    let activeCard = Card("Active accounts", subtitle: "live Vision profiles", accent: hex("#34D399"))
    let sessionsCard = Card("Sessions", accent: hex("#22D3EE"))
    let logCard = Card("Log", accent: hex("#94A3B8"))

    var detailItems: [(label: NSTextField, ctl: NSView, full: Bool)] = []
    let proxiesBox = ScrollBox()
    let cardsBox = ScrollBox()
    let emailsBox = ScrollBox()
    let activeBox = ScrollBox()
    let logBox = ScrollBox()
    let testBtn: NSButton
    let startBtn: NSButton
    let stopBtn: NSButton
    let resumeBtn: NSButton
    let tileCheck: NSButton
    let keepCheck: NSButton
    let buyCardsCheck: NSButton
    let qtyField = Field("all")
    let qtyLabel = lbl("sessions", size: 11.5, color: C.muted)
    let seqCheck = makeCheck("one at a time", target: nil, action: nil)
    let respawnCheck = makeCheck("respawn when closed", target: nil, action: nil)
    let addrCheck = makeCheck("use card billing", target: nil, action: nil)
    let activeToggle = makeCheck("show active accounts", target: nil, action: nil)
    let cardsCountL = lbl("0 cards", size: 11, color: C.muted)
    // streamer mode: frosted blur over the card / proxy panels so credentials are not visible on stream
    let streamerCheck = makeCheck("streamer", target: nil, action: nil)
    let cardsBlur = NSVisualEffectView()
    let proxiesBlur = NSVisualEffectView()
    var rows: [SessionRow] = []
    let emptyL = lbl("no sessions yet — hit Start to spin up accounts", size: 11.5, color: C.muted)

    override init(frame: NSRect) {
        testBtn = makeButton("Test proxies", bg: C.field, fg: C.text, border: C.border, target: nil, action: nil)
        startBtn = makeButton("Start", bg: C.accent, fg: hex("#052E16"), target: nil, action: nil)
        stopBtn = makeButton("Stop all", bg: C.field, fg: C.danger, border: C.border, target: nil, action: nil)
        resumeBtn = makeButton("Resume paused", bg: C.field, fg: C.text, border: C.border, target: nil, action: nil)
        tileCheck = makeCheck("tile windows", target: nil, action: nil)
        keepCheck = makeCheck("stay open at $99.99", target: nil, action: nil)
        buyCardsCheck = makeCheck("buy with cards", target: nil, action: nil)
        super.init(frame: frame)
        autoresizingMask = [.width, .height]
        for v in [headerTitle, headerDot, headerSub, proxyBadge, scLabel] { addSubview(v) }
        bannerBg.wantsLayer = true
        bannerBg.layer?.cornerRadius = 9
        bannerBg.layer?.borderWidth = 1
        bannerBg.layer?.backgroundColor = C.field.cgColor
        bannerBg.layer?.borderColor = C.border.cgColor
        addSubview(bannerBg); addSubview(bannerL)
        for c in [detailsCard, proxiesCard, cardsCard, activeCard, logCard] { addSubview(c) }
        proxiesCard.addSubview(proxiesBox); proxiesCard.addSubview(testBtn)
        cardsCard.addSubview(cardsBox); cardsCard.addSubview(addrCheck); cardsCard.addSubview(cardsCountL)
        emailsCard.addSubview(emailsBox)
        activeCard.addSubview(activeBox)
        for b in [cardsBlur, proxiesBlur] {
            b.material = .hudWindow
            b.blendingMode = .withinWindow
            b.state = .active
            b.wantsLayer = true
            b.layer?.cornerRadius = 6
            b.isHidden = true
        }
        cardsCard.addSubview(cardsBlur, positioned: .above, relativeTo: cardsBox)
        proxiesCard.addSubview(proxiesBlur, positioned: .above, relativeTo: proxiesBox)
        addSubview(streamerCheck)

        logCard.addSubview(logBox)
        for b in [startBtn, stopBtn, resumeBtn] { addSubview(b) }
        addSubview(qtyField); addSubview(qtyLabel); addSubview(seqCheck); addSubview(buyCardsCheck)
        respawnCheck.state = .on
        addrCheck.state = .on
        buyCardsCheck.state = .on
        keepCheck.state = .on
        respawnCheck.state = .on
        activeToggle.state = .on
        tileCheck.state = .on
    }
    required init?(coder: NSCoder) { fatalError() }

    /// streamer mode: blur the card + proxy panels (frosted NSVisualEffectView over the text boxes)
    func applyStreamer() {
        let on = streamerCheck.state == .on
        cardsBlur.isHidden = !on
        proxiesBlur.isHidden = !on
    }

    func setDetailRows(_ rows: [(String, NSView)]) {
        for it in detailItems { it.label.removeFromSuperview(); it.ctl.removeFromSuperview() }
        detailItems.removeAll()
        for (name, v) in rows {
            let l = lbl(name, size: 11, color: C.muted)
            detailsCard.addSubview(l)
            detailsCard.addSubview(v)
            detailItems.append((label: l, ctl: v, full: name == "Street"))
        }
        needsLayout = true
    }

    func setCardsCount(_ n: Int) {
        cardsCountL.stringValue = n == 1 ? "1 card" : "\(n) cards"
        cardsCountL.textColor = n > 0 && buyCardsCheck.state == .on ? C.accent : C.muted
        needsLayout = true
    }

    func setScBalance(_ v: Double) {
        scLabel.stringValue = String(format: "SC %.2f", v)
        needsLayout = true
    }

    func setBanner(_ kind: String, active: Int) {
        bannerKind = kind
        switch kind {
        case "manual":
            bannerL.stringValue = "◆  MANUAL CONTROL — automation paused"
            bannerL.textColor = C.warn
            bannerBg.layer?.backgroundColor = C.warn.withAlphaComponent(0.14).cgColor
            bannerBg.layer?.borderColor = C.warn.withAlphaComponent(0.5).cgColor
        case "active":
            bannerL.stringValue = "●  AUTOMATION IN PROGRESS" + (active > 0 ? " · \(active) active" : "")
            bannerL.textColor = C.accent
            bannerBg.layer?.backgroundColor = C.accent.withAlphaComponent(0.14).cgColor
            bannerBg.layer?.borderColor = C.accent.withAlphaComponent(0.5).cgColor
        default:
            bannerL.stringValue = "●  IDLE"
            bannerL.textColor = C.muted
            bannerBg.layer?.backgroundColor = C.field.cgColor
            bannerBg.layer?.borderColor = C.border.cgColor
        }
        needsLayout = true
    }

    func addRow(_ r: SessionRow) {
        rows.append(r)   // kept for bookkeeping only — the Sessions panel is gone, everything is in the log
    }
    func clearRows() {
        rows.removeAll()
    }

    func showToast(_ text: String, color: NSColor = C.accent) {
        let f = NSFont.systemFont(ofSize: 13, weight: .bold)
        let tw = textWidth(text, font: f) + 34
        let w = min(max(tw, 170), max(200, bounds.width - 60))
        let h: CGFloat = 34
        let box = NSView(frame: NSRect(x: (bounds.width - w) / 2, y: 86, width: w, height: h))
        box.wantsLayer = true
        box.layer?.backgroundColor = color.cgColor
        box.layer?.cornerRadius = 17
        box.alphaValue = 0
        let l = lbl(text, size: 13, color: hex("#052E16"), bold: true)
        l.alignment = .center
        l.frame = NSRect(x: 0, y: (h - lineHeight(f)) / 2, width: w, height: lineHeight(f))
        box.addSubview(l)
        addSubview(box)
        let scale = CABasicAnimation(keyPath: "transform.scale")
        scale.fromValue = 0.82
        scale.toValue = 1.0
        scale.duration = 0.28
        scale.timingFunction = CAMediaTimingFunction(name: .easeOut)
        box.layer?.add(scale, forKey: "scaleIn")
        NSAnimationContext.runAnimationGroup({ ctx in
            ctx.duration = 0.2
            box.animator().alphaValue = 1
        }, completionHandler: {
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.6) {
                NSAnimationContext.runAnimationGroup({ ctx in ctx.duration = 0.35; box.animator().alphaValue = 0 }, completionHandler: { box.removeFromSuperview() })
            }
        })
    }

    override func layout() {
        super.layout()
        let W = bounds.width, H = bounds.height
        let pad: CGFloat = 18
        let gap: CGFloat = 12

        // ---------- header ----------
        let hfTitle = NSFont.systemFont(ofSize: 19, weight: .semibold)
        let hfDot = NSFont.systemFont(ofSize: 10)
        let hfSub = NSFont.systemFont(ofSize: 12.5)
        let baseX: CGFloat = 80   // clear the traffic lights (fullSizeContentView)
        let tw0 = textWidth("CrownCoins", font: hfTitle) + 2
        headerTitle.frame = NSRect(x: baseX, y: 12, width: tw0, height: lineHeight(hfTitle))
        let dotW = textWidth("●", font: hfDot) + 2
        let dx0 = baseX + tw0 + 6
        headerDot.frame = NSRect(x: dx0, y: 12 + (lineHeight(hfTitle) - lineHeight(hfDot)) / 2, width: dotW, height: lineHeight(hfDot))
        let subW = textWidth("control", font: hfSub) + 2
        let sx0 = dx0 + dotW + 8
        headerSub.frame = NSRect(x: sx0, y: 12 + (lineHeight(hfTitle) - lineHeight(hfSub)) / 2, width: subW, height: lineHeight(hfSub))
        if let bf = proxyBadge.font {
            let bw = textWidth(proxyBadge.stringValue, font: bf) + 4
            proxyBadge.frame = NSRect(x: W - pad - bw, y: 12 + (lineHeight(hfTitle) - lineHeight(bf)) / 2, width: bw, height: lineHeight(bf))
            let bnF = bannerL.font ?? NSFont.systemFont(ofSize: 11, weight: .semibold)
            let bnW = textWidth(bannerL.stringValue, font: bnF) + 26
            let bnH: CGFloat = 24
            let bnX = W - pad - bw - 14 - bnW
            bannerBg.frame = NSRect(x: bnX, y: 9, width: bnW, height: bnH)
            bannerL.frame = NSRect(x: bnX + 13, y: 9 + (bnH - lineHeight(bnF)) / 2, width: bnW - 26, height: lineHeight(bnF))
            if let sf = scLabel.font {
                let sw = textWidth(scLabel.stringValue, font: sf) + 4
                scLabel.frame = NSRect(x: bnX - 16 - sw, y: 12 + (lineHeight(hfTitle) - lineHeight(sf)) / 2, width: sw, height: lineHeight(sf))
            }
        }

        // ---------- columns ----------
        let topY: CGFloat = 58
        let colW = W - pad * 2
        let leftW = floor(colW * 0.40)
        let showActive = true
        let midW: CGFloat = showActive ? 330 : (colW - leftW - gap)
        let rightW = showActive ? (colW - leftW - midW - gap * 2) : 0
        let innerL = leftW - 28
        let innerM = midW - 28
        let innerR = max(0, rightW - 28)

        // ---------- details (labels above fields, 2 columns) ----------
        let labH: CGFloat = 12, fldH: CGFloat = 26, rowGap: CGFloat = 6
        var rowsCount = 0
        var cCount = 0
        for it in detailItems {
            if it.full { if cCount > 0 { rowsCount += 1; cCount = 0 }; rowsCount += 1 }
            else { cCount += 1; if cCount == 2 { rowsCount += 1; cCount = 0 } }
        }
        if cCount > 0 { rowsCount += 1 }
        let rowPitch = labH + 3 + fldH + rowGap
        let detailsH = detailsCard.contentTop + CGFloat(max(rowsCount, 1)) * rowPitch - rowGap + 12
        detailsCard.frame = NSRect(x: pad, y: topY, width: leftW, height: detailsH)

        var y = detailsCard.contentTop
        var col = 0
        let cw = (innerL - 12) / 2
        for it in detailItems {
            if it.full && col > 0 { y += rowPitch; col = 0 }
            let x = 14 + (it.full ? 0 : CGFloat(col) * (cw + 12))
            let w = it.full ? innerL : cw
            let lh = lineHeight(it.label.font ?? NSFont.systemFont(ofSize: 11))
            it.label.frame = NSRect(x: x, y: y + (labH - lh) / 2, width: w, height: lh)
            let cy = y + labH + 3
            if it.ctl is NSPopUpButton {
                it.ctl.frame = NSRect(x: x, y: cy, width: 150, height: fldH)
            } else if it.ctl is Field {
                it.ctl.frame = NSRect(x: x, y: cy, width: w, height: fldH)
            } else {
                it.ctl.frame = NSRect(x: x, y: cy, width: w, height: fldH)
                let widths: [CGFloat] = [58, 58, 84]
                var sx: CGFloat = 0
                for (i, sub) in it.ctl.subviews.enumerated() where i < 3 {
                    sub.frame = NSRect(x: sx, y: 0, width: widths[min(i, 2)], height: fldH)
                    sx += widths[min(i, 2)] + 6
                }
            }
            if it.full { y += rowPitch } else { col += 1; if col == 2 { col = 0; y += rowPitch } }
        }

        let topH = detailsH

        // ---------- cards + proxies (middle column) ----------
        let midX = pad + leftW + gap
        let cardsH: CGFloat = 168
        cardsCard.frame = NSRect(x: midX, y: topY, width: midW, height: cardsH)
        let cRowY = cardsH - 14 - 20
        cardsBox.frame = NSRect(x: 14, y: cardsCard.contentTop, width: innerM, height: max(30, cRowY - 8 - cardsCard.contentTop))
        cardsBlur.frame = cardsBox.frame
        let ucbW = textWidth((addrCheck as? Toggle)?.labelText ?? "use card billing", font: NSFont.systemFont(ofSize: 12, weight: .medium)) + 44
        addrCheck.frame = NSRect(x: 14, y: cRowY, width: ucbW, height: 20)
        cardsCountL.frame = NSRect(x: 14 + innerM - 70, y: cRowY, width: 70, height: 20)
        cardsCountL.alignment = .right

        let proxiesY = topY + cardsH + gap
        let proxiesH = max(120, topH - cardsH - gap)
        proxiesCard.frame = NSRect(x: midX, y: proxiesY, width: midW, height: proxiesH)
        proxiesBox.frame = NSRect(x: 14, y: proxiesCard.contentTop, width: innerM, height: max(40, proxiesH - proxiesCard.contentTop - 46))
        proxiesBlur.frame = proxiesBox.frame
        testBtn.frame = NSRect(x: 14, y: proxiesCard.bounds.height - 34, width: 104, height: 26)

        // ---------- active accounts (right column, toggleable) ----------
        activeCard.isHidden = !showActive
        if showActive {
            activeCard.frame = NSRect(x: midX + midW + gap, y: topY, width: rightW, height: topH)
            activeBox.frame = NSRect(x: 14, y: activeCard.contentTop, width: innerR, height: max(60, topH - activeCard.contentTop - 12))
        }

        // ---------- actions row ----------
        let actY = topY + topH + gap
        startBtn.frame = NSRect(x: pad, y: actY, width: 104, height: 34)
        stopBtn.frame = NSRect(x: pad + 104 + 10, y: actY, width: 96, height: 34)
        resumeBtn.frame = NSRect(x: pad + 104 + 10 + 96 + 10, y: actY, width: 124, height: 34)
        let qx = pad + 104 + 10 + 96 + 10 + 124 + 24
        qtyLabel.frame = NSRect(x: qx, y: actY + 10, width: 54, height: 15)
        qtyField.frame = NSRect(x: qx + 56, y: actY + 2, width: 54, height: 30)
        let seqW = textWidth((seqCheck as? Toggle)?.labelText ?? "one at a time", font: NSFont.systemFont(ofSize: 12, weight: .medium)) + 44
        seqCheck.frame = NSRect(x: qx + 56 + 54 + 16, y: actY + 7, width: seqW, height: 20)
        let buyW = textWidth((buyCardsCheck as? Toggle)?.labelText ?? "buy with cards", font: NSFont.systemFont(ofSize: 12, weight: .medium)) + 44
        buyCardsCheck.frame = NSRect(x: qx + 56 + 54 + 16 + seqW + 14, y: actY + 7, width: buyW, height: 20)
        let stW = textWidth((streamerCheck as? Toggle)?.labelText ?? "streamer", font: NSFont.systemFont(ofSize: 12, weight: .medium)) + 44
        streamerCheck.frame = NSRect(x: qx + 56 + 54 + 16 + seqW + 14 + buyW + 14, y: actY + 7, width: stW, height: 20)

        // ---------- auto-address toggle in the Details header ----------

        // ---------- log (takes all remaining space) ----------
        let logY = actY + 34 + gap
        let logH = max(120, H - logY - pad)
        logCard.frame = NSRect(x: pad, y: logY, width: colW, height: logH)
        logBox.frame = NSRect(x: 14, y: logCard.contentTop, width: colW - 28, height: max(40, logH - logCard.contentTop - 12))
    }
}

// MARK: - app delegate

// MARK: - card dump auto-format (raw paste → number|exp|cvv|street|city|state|zip)

let US_STATES_CARD: Set<String> = Set("AL AK AZ AR CA CO CT DE FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY DC".split(separator: " ").map(String.init))
// full state names ("Michigan") — card dumps often use them; without this the line failed to normalise and the
// box was left unfilled/unformatted (same bug we fixed in lib/cards.mjs)
let US_STATE_NAMES_CARD: [String: String] = [
    "alabama": "AL", "alaska": "AK", "arizona": "AZ", "arkansas": "AR", "california": "CA", "colorado": "CO",
    "connecticut": "CT", "delaware": "DE", "florida": "FL", "georgia": "GA", "hawaii": "HI", "idaho": "ID",
    "illinois": "IL", "indiana": "IN", "iowa": "IA", "kansas": "KS", "kentucky": "KY", "louisiana": "LA",
    "maine": "ME", "maryland": "MD", "massachusetts": "MA", "michigan": "MI", "minnesota": "MN", "mississippi": "MS",
    "missouri": "MO", "montana": "MT", "nebraska": "NE", "nevada": "NV", "new hampshire": "NH", "new jersey": "NJ",
    "new mexico": "NM", "new york": "NY", "north carolina": "NC", "north dakota": "ND", "ohio": "OH", "oklahoma": "OK",
    "oregon": "OR", "pennsylvania": "PA", "rhode island": "RI", "south carolina": "SC", "south dakota": "SD",
    "tennessee": "TN", "texas": "TX", "utah": "UT", "vermont": "VT", "virginia": "VA", "washington": "WA",
    "west virginia": "WV", "wisconsin": "WI", "wyoming": "WY", "district of columbia": "DC",
]
let STREET_SUFFIX_CARD: Set<String> = Set("st street ave avenue rd road dr drive ln lane ct court blvd boulevard way cir circle pl place hwy highway trl trail loop pkwy parkway ter terrace sq square cv cove pt point xing crossing run pass bnd bend aly alley mnr manor est estates hls hills vw view pk park trce trace fwy freeway plz plaza rte route spur walk path pike ctr center cres crescent grv grove mdw meadow lks lakes ldg lodge vly valley vlg village jct junction sta station hts heights dw divide".split(separator: " ").map(String.init))

let APT_WORDS_CARD: Set<String> = Set(["apt", "apartment", "unit", "ste", "suite", "bldg", "fl", "floor", "rm", "#"])

func normCardExp(_ s: String) -> String {
    let t = s.trimmingCharacters(in: .whitespaces).replacingOccurrences(of: " ", with: "")
    let parts = t.split(whereSeparator: { $0 == "/" || $0 == "-" })
    if parts.count == 2, let mm = Int(parts[0]), let yy = Int(parts[1]) {
        return String(format: "%02d/%02d", min(12, max(1, mm)), yy % 100)
    }
    if t.count == 4, Int(t) != nil {
        let mm = Int(t.prefix(2)) ?? 1, yy = Int(t.suffix(2)) ?? 0
        return String(format: "%02d/%02d", min(12, max(1, mm)), yy)
    }
    return t
}

/// Parse ONE raw card dump line (comma or whitespace separated, lots of extra columns) → `number|exp|cvv|street|city|state|zip`.
/// Name, phone, email, IP, extras are dropped. Already-pipe-formatted lines are returned unchanged.
func normalizeCardLine(_ raw: String) -> String {
    let line = raw.trimmingCharacters(in: .whitespaces)
    if line.isEmpty || line.hasPrefix("#") { return line }
    if line.contains("|") {
        let f = line.components(separatedBy: "|").map { $0.trimmingCharacters(in: .whitespaces) }
        let d = (f.first ?? "").filter { $0.isNumber }
        if f.count >= 7 && d.count >= 12 && d.count <= 19 { return line }
    }
    // comma or TAB separated → each token is a whole field; plain whitespace → word tokens
    let hasTab = line.contains("\t")
    let comma = line.contains(",") || hasTab
    let t: [String] = line.contains(",")
        ? line.components(separatedBy: ",").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
        : hasTab
            ? line.components(separatedBy: "\t").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
            : line.split(whereSeparator: { $0 == " " }).map(String.init)
    if t.count < 5 { return line }
    func digitsOf(_ s: String) -> String { String(s.filter { $0.isNumber }) }
    func isZipTok(_ s: String) -> Bool {
        let x = s.trimmingCharacters(in: .whitespaces)
        if x.count == 5 && x.allSatisfy({ $0.isNumber }) { return true }
        let p = x.split(separator: "-", omittingEmptySubsequences: false)
        return p.count == 2 && p[0].count == 5 && p[1].count == 4 && p.allSatisfy { $0.allSatisfy({ $0.isNumber }) }
    }
    func isCardNumTok(_ s: String) -> Bool {
        let x = s.trimmingCharacters(in: .whitespaces)
        guard x.allSatisfy({ $0.isNumber || $0 == " " || $0 == "-" }) else { return false }
        let n = x.filter { $0.isNumber }.count
        return n >= 13 && n <= 19
    }
    func isExpTok(_ s: String) -> Bool {
        let x = s.trimmingCharacters(in: .whitespaces)
        if x.count == 4 && x.allSatisfy({ $0.isNumber }) {
            // MMYY (e.g. 0727)
            if let mm = Int(x.prefix(2)), (1...12).contains(mm) { return true }
        }
        let p = x.split(whereSeparator: { $0 == "/" || $0 == "-" })
        guard p.count == 2, let mm = Int(p[0]), (1...12).contains(mm) else { return false }
        return p[1].count == 2 || p[1].count == 4
    }
    var numIdx = -1, expIdx = -1, cvvIdx = -1
    for (i, tok) in t.enumerated() {
        if numIdx < 0 { if isCardNumTok(tok) { numIdx = i }; continue }
        if expIdx < 0 { if isExpTok(tok) { expIdx = i }; continue }
        if cvvIdx < 0 && (tok.count == 3 || tok.count == 4) && tok.allSatisfy({ $0.isNumber }) && !isZipTok(tok) { cvvIdx = i; break }
    }
    if numIdx < 0 || expIdx < 0 || cvvIdx < 0 { return line }
    let number = digitsOf(t[numIdx])
    let exp = normCardExp(t[expIdx])
    let cvv = digitsOf(t[cvvIdx])
    // street starts at the first house-number token after the cvv (the name before it is dropped)
    var start = -1
    if cvvIdx + 1 < t.count {
        for i in (cvvIdx + 1)..<t.count { if t[i].first?.isNumber == true { start = i; break } }
    }
    if start < 0 { return line }
    // state + zip: 2-letter US state followed (within 2 tokens) by a ZIP
    var stateIdx = -1, zipIdx = -1, stateAbbr = ""
    if start < t.count {
        for i in start..<t.count {
            let tok = String(t[i].uppercased().filter { $0.isLetter })
            let plain = t[i].uppercased().filter { $0.isLetter || $0 == " " }
                .split(separator: " ").joined(separator: " ").lowercased()
            var abbr = ""
            if tok.count == 2 && US_STATES_CARD.contains(tok) { abbr = tok }
            else if let a = US_STATE_NAMES_CARD[plain] { abbr = a }
            if abbr.isEmpty { continue }
            let hi = min(i + 2, t.count - 1)
            if i + 1 <= hi { for j in (i + 1)...hi where isZipTok(t[j]) { stateIdx = i; zipIdx = j; stateAbbr = abbr; break } }
            if stateIdx >= 0 { break }
        }
    }
    if stateIdx < 0 || zipIdx < 0 { return line }
    var street = "", city = ""
    if comma {
        street = t[start]
        city = stateIdx - 1 > start ? t[stateIdx - 1] : ""
    } else {
        var sEnd = -1
        if start < stateIdx {
            for i in start..<stateIdx {
                let w = String(t[i].lowercased().filter { $0.isLetter })
                if STREET_SUFFIX_CARD.contains(w) { sEnd = i; break }
            }
        }
        if sEnd < 0 { sEnd = max(start, stateIdx - 2) }
        // include "Apt 2" / "Unit B" style continuation after the street suffix
        var j = sEnd + 1
        while j < stateIdx {
            let w = String(t[j].lowercased().filter { $0.isLetter || $0.isNumber || $0 == "#" })
            if !APT_WORDS_CARD.contains(w) { break }
            j += 1
            if j < stateIdx && t[j].allSatisfy({ $0.isLetter || $0.isNumber || $0 == "-" }) { j += 1 }
            sEnd = j - 1
        }
        street = t[start...sEnd].joined(separator: " ")
        city = sEnd + 1 < stateIdx ? t[(sEnd + 1)..<stateIdx].joined(separator: " ") : ""
        if city.isEmpty && stateIdx - 1 >= start {
            city = t[stateIdx - 1]
            street = stateIdx - 1 > start ? t[start..<(stateIdx - 1)].joined(separator: " ") : t[start]
        }
    }
    street = street.replacingOccurrences(of: "  ", with: " ").trimmingCharacters(in: .whitespaces)
    city = city.replacingOccurrences(of: "  ", with: " ").trimmingCharacters(in: .whitespaces)
    let state = stateAbbr.isEmpty ? String(t[stateIdx].uppercased().filter { $0.isLetter }) : stateAbbr
    let zip = t[zipIdx].trimmingCharacters(in: .whitespaces)
    if number.isEmpty || exp.isEmpty || street.isEmpty || state.isEmpty || zip.isEmpty { return line }
    return "\(number)|\(exp)|\(cvv)|\(street)|\(city)|\(state)|\(zip)"
}

/// Normalise a whole cards box (bulk paste, any mix of formats). Empty lines preserved.
func normalizeCardsText(_ text: String) -> String {
    return text.components(separatedBy: "\n").map { normalizeCardLine($0) }.joined(separator: "\n")
}

/// Parse the Proxies box (one per line). Accepts:
///   host:port:user:pass        (legacy / settings.json form)
///   user:pass@host:port        (raw socks5 URL parts, with or without socks5:// prefix)
///   name|anything-of-the-above (explicit name prefix)
/// Bottingtools session usernames get a short name: bt-<first 8 of session-id>.
func parseProxyLines(_ text: String) -> [[String: Any]] {
    var out: [[String: Any]] = []
    var usedNames: [String: Int] = [:]
    var seenKeys = Set<String>()
    for raw in text.components(separatedBy: "\n") {
        let line = raw.trimmingCharacters(in: .whitespaces)
        if line.isEmpty || line.hasPrefix("#") { continue }
        var name = ""
        var rest = line
        if let i = line.firstIndex(of: "|") {
            name = String(line[..<i]).trimmingCharacters(in: .whitespaces)
            rest = String(line[line.index(after: i)...]).trimmingCharacters(in: .whitespaces)
        }
        for scheme in ["socks5://", "socks5h://", "socks4://", "http://", "https://"] {
            if rest.lowercased().hasPrefix(scheme) { rest = String(rest.dropFirst(scheme.count)) }
        }
        var host = "", user = "", pass = ""
        var port = 1080
        if let at = rest.firstIndex(of: "@") {
            // user:pass@host:port
            let creds = String(rest[..<at])
            let hp = String(rest[rest.index(after: at)...])
            let cp = creds.split(separator: ":", maxSplits: 1, omittingEmptySubsequences: false).map(String.init)
            user = cp.first ?? ""
            if cp.count > 1 { pass = cp[1] }
            let hparts = hp.split(separator: ":").map(String.init)
            host = hparts.first ?? ""
            if hparts.count > 1, let p = Int(hparts[1]) { port = p }
        } else {
            // host:port:user:pass
            let parts = rest.split(separator: ":", omittingEmptySubsequences: false).map(String.init)
            guard parts.count >= 2 else { continue }
            host = parts[0]
            port = Int(parts[1]) ?? 1080
            if parts.count >= 3 { user = parts[2] }
            if parts.count >= 4 { pass = parts[3] }
        }
        if host.isEmpty { continue }
        let key = "\(host):\(port):\(user)"
        if !seenKeys.insert(key).inserted { continue }          // skip exact duplicates
        if name.isEmpty {
            // bottingtools: user contains "session-<hex>" -> bt-<first 8 hex>
            if let r = user.range(of: "session-([0-9a-fA-F]+)", options: .regularExpression) {
                let hex = String(user[r]).replacingOccurrences(of: "session-", with: "")
                name = "bt-" + String(hex.prefix(8)).lowercased()
            } else { name = host }
        }
        let seen = (usedNames[name] ?? 0) + 1
        usedNames[name] = seen
        if seen > 1 { name = name + "#\(seen)" }
        var p: [String: Any] = ["name": name, "type": "SOCKS5", "host": host, "port": port]
        if !user.isEmpty { p["username"] = user }
        if !pass.isEmpty { p["password"] = pass }
        out.append(p)
    }
    return out
}

final class AppDelegate: NSObject, NSApplicationDelegate, NSTextViewDelegate {
    var win: NSWindow!
    var canvas: Canvas!
    let root: URL = {
        let exe = Bundle.main.executableURL ?? URL(fileURLWithPath: CommandLine.arguments[0])
        let r = exe.deletingLastPathComponent().deletingLastPathComponent()
        if FileManager.default.fileExists(atPath: r.appendingPathComponent("signup.mjs").path) { return r }
        return URL(fileURLWithPath: NSHomeDirectory()).appendingPathComponent("crowncoins")
    }()

    let fFirst = Field("John")
    let fLast = Field("Test")
    let fTitle = NSPopUpButton(frame: .zero, pullsDown: false)
    let fDobM = Field("05"); let fDobD = Field("14"); let fDobY = Field("1990")
    let fPass = Field("Probe123!xyz")
    let fStreet = Field("123 Main St")
    let fCity = Field("Austin")
    let fState = NSPopUpButton(frame: .zero, pullsDown: false)
    let fZip = Field("78701")
    let fCountry = Field("US")
    var sessions: [SessionRun] = []
    var proxyBadge: NSTextField!
    var goalWindows: [String: String] = [:]   // vision profileId -> email (waiting for its window to be closed)
    var visionToken = ""
    var visionLocalBase = "http://127.0.0.1:3030"
    var respawnTick = 0
    var zfKey = ""
    var visionFolderName = "CrownCoins"
    var visionApiBase = "https://api.browser.vision/api/v1"
    var profileNamesCache: [String: String] = [:]
    var lastProfileFetch = Date.distantPast
    var stoppedByUser = false
    var zfEmails = Set<String>()

    let states = ["AL","AK","AZ","AR","CA","CO","CT","DE","FL","GA","HI","ID","IL","IN","IA","KS","KY","LA","ME","MD","MA","MI","MN","MS","MO","MT","NE","NV","NH","NJ","NM","NY","NC","ND","OH","OK","OR","PA","RI","SC","SD","TN","TX","UT","VT","VA","WA","WV","WI","WY"]

    func buildMenu() {
        let main = NSMenu()
        // App menu
        let appItem = NSMenuItem()
        main.addItem(appItem)
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "About CrownCoins Control", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "Hide CrownCoins Control", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        appMenu.addItem(withTitle: "Quit CrownCoins Control", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu
        // Edit menu (needed for Cmd+C/V/X/A/Z in text fields)
        let editItem = NSMenuItem()
        main.addItem(editItem)
        let edit = NSMenu(title: "Edit")
        edit.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
        let redo = edit.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "z")
        redo.keyEquivalentModifierMask = [.command, .shift]
        edit.addItem(.separator())
        edit.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        edit.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        edit.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        edit.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editItem.submenu = edit
        // Window menu
        let winItem = NSMenuItem()
        main.addItem(winItem)
        let winMenu = NSMenu(title: "Window")
        winMenu.addItem(withTitle: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        winMenu.addItem(withTitle: "Close", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        winItem.submenu = winMenu
        NSApp.mainMenu = main
    }

    func startVisionWatchdog() {
        visionWatchdog?.invalidate()
        visionWatchdog = Timer.scheduledTimer(withTimeInterval: 6, repeats: true) { [weak self] _ in
            guard let self = self, let url = URL(string: self.visionLocalBase + "/list") else { return }
            var req = URLRequest(url: url); req.setValue(self.visionToken, forHTTPHeaderField: "X-Token"); req.timeoutInterval = 3
            URLSession.shared.dataTask(with: req) { data, _, err in
                guard let err = err else { return }
                DispatchQueue.main.async {
                    let now = Date.now.timeIntervalSince1970
                    guard now - self.lastVisionLaunch > 25 else { return }
                    self.lastVisionLaunch = now
                    self.appendLog("Vision API unreachable (\(err.localizedDescription)) — relaunching Vision.app …")
                    let p = Process()
                    p.executableURL = URL(fileURLWithPath: "/usr/bin/open")
                    p.arguments = ["-a", "Vision"]
                    try? p.run()
                }
            }.resume()
        }
    }

    func applicationDidFinishLaunching(_ n: Notification) {
        if let tc = ProcessInfo.processInfo.environment["CC_TEST_CARDS"] { print(normalizeCardsText(tc)); exit(0) }
        if let tp = ProcessInfo.processInfo.environment["CC_TEST_PROXIES"] {
            for p in parseProxyLines(tp) { print("\(p["name"] ?? "")|\(p["host"] ?? ""):\(p["port"] ?? 1080):\(p["username"] ?? ""):\(p["password"] ?? "")") }
            exit(0)
        }
        NSApp.setActivationPolicy(.regular)
        buildMenu()
        NSApp.appearance = NSAppearance(named: .darkAqua)

        var ww: CGFloat = 1180, wh: CGFloat = 780
        if let vf = NSScreen.main?.visibleFrame {
            ww = min(ww, vf.width - 24)
            wh = min(wh, vf.height - 8)
        }
        if let sz = ProcessInfo.processInfo.environment["CC_UI_SIZE"] {
            let p = sz.lowercased().split(separator: "x")
            if p.count == 2, let a = Double(p[0]), let b = Double(p[1]) { ww = CGFloat(a); wh = CGFloat(b) }
        }
        win = NSWindow(contentRect: NSRect(x: 0, y: 0, width: ww, height: wh), styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView], backing: .buffered, defer: false)
        win.title = "CrownCoins Control"
        win.titleVisibility = .hidden
        win.titlebarAppearsTransparent = true
        win.isMovableByWindowBackground = true
        win.backgroundColor = C.bg
        win.minSize = NSSize(width: 960, height: 660)
        if let vf = NSScreen.main?.visibleFrame {
            win.setFrame(NSRect(x: vf.midX - ww / 2, y: vf.maxY - wh, width: ww, height: wh), display: false)
        } else { win.center() }

        canvas = Canvas(frame: NSRect(x: 0, y: 0, width: ww, height: wh))
        win.contentView = canvas
        canvas.cardsBox.tv.delegate = self
        proxyBadge = canvas.proxyBadge

        fTitle.addItems(withTitles: ["Mr.", "Ms.", "Mrs.", "Other"])
        fState.addItems(withTitles: states)
        let dobBox = NSView()
        dobBox.addSubview(fDobM); dobBox.addSubview(fDobD); dobBox.addSubview(fDobY)

        canvas.setDetailRows([
            ("First name", fFirst), ("Last name", fLast), ("Title", fTitle),
            ("Password", fPass), ("DOB", dobBox), ("Country", fCountry),
            ("Street", fStreet),
            ("City", fCity), ("State", fState), ("ZIP", fZip),
        ])
        canvas.addrCheck.target = self; canvas.addrCheck.action = #selector(toggleAddrMode)
        canvas.seqCheck.target = self; canvas.seqCheck.action = #selector(uiStateChanged)
        canvas.buyCardsCheck.target = self; canvas.buyCardsCheck.action = #selector(uiStateChanged)
        canvas.streamerCheck.target = self; canvas.streamerCheck.action = #selector(streamerChanged)
        canvas.testBtn.target = self; canvas.testBtn.action = #selector(testProxies)
        canvas.startBtn.target = self; canvas.startBtn.action = #selector(startSessions)
        canvas.stopBtn.target = self; canvas.stopBtn.action = #selector(stopAll)
        canvas.resumeBtn.target = self; canvas.resumeBtn.action = #selector(resumePaused)

        loadDefaults()
        syncAddrDim()
        Timer.scheduledTimer(withTimeInterval: 2.0, repeats: true) { [weak self] _ in self?.pollClosedWindows() }
        Timer.scheduledTimer(withTimeInterval: 3.0, repeats: true) { [weak self] _ in self?.saveUiState(); self?.refreshActiveAccounts() }
        let nc = NotificationCenter.default
        nc.addObserver(forName: NSControl.textDidEndEditingNotification, object: nil, queue: .main) { [weak self] _ in self?.saveUiState() }
        nc.addObserver(forName: NSText.didEndEditingNotification, object: nil, queue: .main) { [weak self] _ in self?.saveUiState() }
        nc.addObserver(forName: NSWindow.willCloseNotification, object: win, queue: .main) { [weak self] _ in self?.saveUiState(force: true) }
        win.makeKeyAndOrderFront(nil)
        canvas.needsLayout = true
        NSApp.activate(ignoringOtherApps: true)
        startVisionWatchdog()
        restoreRebuyQueue()
        if let shot = ProcessInfo.processInfo.environment["CC_UI_SHOT"] {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.8) {
                self.canvas.layoutSubtreeIfNeeded()
                if let rep = self.canvas.bitmapImageRepForCachingDisplay(in: self.canvas.bounds) {
                    self.canvas.cacheDisplay(in: self.canvas.bounds, to: rep)
                    if let png = rep.representation(using: .png, properties: [:]) { try? png.write(to: URL(fileURLWithPath: shot)) }
                }
                if ProcessInfo.processInfo.environment["CC_UI_SHOT_QUIT"] != nil { exit(0) }
            }
        }
    }

    // MARK: UI state memory (ui-state.json)

    var uiStatePath: String { root.appendingPathComponent("ui-state.json").path }
    var lastUiSaved = ""
    var lastCardsText = ""
    var cardsBusy = false

    /// Cards box: any paste/typing is auto-formatted into `number|exp|cvv|street|city|state|zip` (bulk ok, mixed formats ok).
    func textDidChange(_ notification: Notification) {
        guard let tv = notification.object as? NSTextView, tv === canvas.cardsBox.tv else { return }
        if cardsBusy { return }
        cardsBusy = true        // also stops saveUiState from adopting the old file cards over this edit
        let cur = tv.string
        let out = normalizeCardsText(cur)
        if out != cur {
            tv.string = out
            tv.setSelectedRange(NSRange(location: (out as NSString).length, length: 0))
        }
        lastCardsText = tv.string
        let n = parseCardsForEnv().count
        if n != lastCardsCount { lastCardsCount = n; canvas.setCardsCount(n) }
        saveUiState()
        cardsBusy = false
    }

    func fileCardsText() -> String? {
        guard let d = try? Data(contentsOf: URL(fileURLWithPath: uiStatePath)),
              let j = try? JSONSerialization.jsonObject(with: d) as? [String: Any],
              let v = j["cards"] as? String else { return nil }
        return v
    }

    func saveUiState(force: Bool = false) {
        // the backend consumes cards in ui-state.json — adopt that unless the user just edited the box
        if !cardsBusy, let fc = fileCardsText(), fc != lastCardsText, canvas.cardsBox.tv.string == lastCardsText {
            canvas.cardsBox.tv.string = fc
            lastCardsText = fc
            let n = parseCardsForEnv().count
            if n != lastCardsCount { lastCardsCount = n; canvas.setCardsCount(n) }
        }
        let d: [String: Any] = [
            "firstName": fFirst.stringValue, "lastName": fLast.stringValue,
            "title": fTitle.titleOfSelectedItem ?? "Mr.",
            "dobMonth": fDobM.stringValue, "dobDay": fDobD.stringValue, "dobYear": fDobY.stringValue,
            "password": fPass.stringValue, "street": fStreet.stringValue, "city": fCity.stringValue,
            "state": fState.titleOfSelectedItem ?? "TX", "zip": fZip.stringValue, "country": fCountry.stringValue,
            "proxies": canvas.proxiesBox.tv.string,
            "emails": canvas.emailsBox.tv.string,
            "quantity": canvas.qtyField.stringValue,
            "cards": canvas.cardsBox.tv.string,
            "buyCards": canvas.buyCardsCheck.state == .on,
            "streamer": canvas.streamerCheck.state == .on,
            "showActive": canvas.activeToggle.state == .on,
            "sequential": canvas.seqCheck.state == .on,
            "tile": canvas.tileCheck.state == .on,
            "keep": canvas.keepCheck.state == .on,
            "respawn": canvas.respawnCheck.state == .on,
            "useCardBilling": canvas.addrCheck.state == .on,
        ]
        guard let data = try? JSONSerialization.data(withJSONObject: d, options: [.prettyPrinted]),
              let str = String(data: data, encoding: .utf8) else { return }
        if !force && str == lastUiSaved { return }
        lastUiSaved = str
        lastCardsText = canvas.cardsBox.tv.string
        try? data.write(to: URL(fileURLWithPath: uiStatePath))
        let n = parseCardsForEnv().count
        if n != lastCardsCount { lastCardsCount = n; canvas.setCardsCount(n) }
    }
    var lastCardsCount = -1

    /// parse the Cards box into the same {number,exp,cvv,name,street,city,state,zip} array flow.mjs expects
    func parseCardsForEnv() -> [[String: Any]] {
        func normExp(_ s: String) -> String {
            let t = s.trimmingCharacters(in: .whitespaces).replacingOccurrences(of: " ", with: "")
            let parts = t.split(whereSeparator: { $0 == "/" || $0 == "-" })
            if parts.count == 2, let mm = Int(parts[0]), let yy = Int(parts[1]) {
                return String(format: "%02d/%02d", min(12, max(1, mm)), yy % 100)
            }
            if t.count == 4, let _ = Int(t) {
                let mm = Int(t.prefix(2)) ?? 1, yy = Int(t.suffix(2)) ?? 0
                return String(format: "%02d/%02d", min(12, max(1, mm)), yy)
            }
            return t
        }
        var out: [[String: Any]] = []
        for raw in normalizeCardsText(canvas.cardsBox.tv.string).split(separator: "\n") {
            let line = raw.trimmingCharacters(in: .whitespaces)
            if line.isEmpty || line.hasPrefix("#") { continue }
            let f = line.components(separatedBy: "|").map { $0.trimmingCharacters(in: .whitespaces) }
            let num = (f.count > 0 ? f[0] : "").filter { $0.isNumber }
            if num.count < 12 || num.count > 19 { continue }   // reject garbage numbers (e.g. an un-normalised line)
            let legacy = f.count >= 8
            out.append([
                "number": num,
                "exp": normExp(f.count > 1 ? f[1] : ""),
                "cvv": f.count > 2 ? f[2].filter { $0.isNumber } : "",
                "name": legacy && f.count > 3 ? f[3] : "",
                "street": legacy ? (f.count > 4 ? f[4] : "") : (f.count > 3 ? f[3] : ""),
                "city": legacy ? (f.count > 5 ? f[5] : "") : (f.count > 4 ? f[4] : ""),
                "state": legacy ? (f.count > 6 ? f[6] : "") : (f.count > 5 ? f[5] : ""),
                "zip": legacy ? (f.count > 7 ? f[7] : "") : (f.count > 6 ? f[6] : ""),
            ])
        }
        return out
    }

    func loadUiState() -> Bool {
        guard let data = try? Data(contentsOf: URL(fileURLWithPath: uiStatePath)),
              let j = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return false }
        if let v = j["firstName"] as? String { fFirst.stringValue = v }
        if let v = j["lastName"] as? String { fLast.stringValue = v }
        if let v = j["title"] as? String, let i = ["Mr.", "Ms.", "Mrs.", "Other"].firstIndex(of: v) { fTitle.selectItem(at: i) }
        if let v = j["dobMonth"] as? String { fDobM.stringValue = v }
        if let v = j["dobDay"] as? String { fDobD.stringValue = v }
        if let v = j["dobYear"] as? String { fDobY.stringValue = v }
        if let v = j["password"] as? String { fPass.stringValue = v }
        if let v = j["street"] as? String { fStreet.stringValue = v }
        if let v = j["city"] as? String { fCity.stringValue = v }
        if let v = j["state"] as? String, let i = states.firstIndex(of: v) { fState.selectItem(at: i) }
        if let v = j["zip"] as? String { fZip.stringValue = v }
        if let v = j["country"] as? String { fCountry.stringValue = v }
        if let v = j["proxies"] as? String { canvas.proxiesBox.tv.string = v }
        if let v = j["emails"] as? String { canvas.emailsBox.tv.string = v }
        if let v = j["quantity"] as? String { canvas.qtyField.stringValue = v }
        if let v = j["cards"] as? String { canvas.cardsBox.tv.string = v; lastCardsText = v }
        if let b = j["buyCards"] as? Bool { canvas.buyCardsCheck.state = b ? .on : .off }
        if let b = j["showActive"] as? Bool { canvas.activeToggle.state = b ? .on : .off }
        if let b = j["sequential"] as? Bool { canvas.seqCheck.state = b ? .on : .off }
        if let b = j["tile"] as? Bool { canvas.tileCheck.state = b ? .on : .off }
        if let b = j["keep"] as? Bool { canvas.keepCheck.state = b ? .on : .off }
        if let b = j["respawn"] as? Bool { canvas.respawnCheck.state = b ? .on : .off }
        if let b = j["streamer"] as? Bool { canvas.streamerCheck.state = b ? .on : .off }
        canvas.applyStreamer()
        if let b = j["useCardBilling"] as? Bool { canvas.addrCheck.state = b ? .on : .off }
        return true
    }

    @objc func uiStateChanged() { saveUiState() }
    @objc func streamerChanged() { canvas.applyStreamer(); saveUiState() }

    // MARK: defaults / parsing

    func loadDefaults() {
        var profile: [String: Any] = [:]
        if let d = try? Data(contentsOf: root.appendingPathComponent("profile.json")), let j = try? JSONSerialization.jsonObject(with: d) as? [String: Any] { profile = j }
        if let v = profile["firstName"] as? String { fFirst.stringValue = v }
        if let v = profile["lastName"] as? String { fLast.stringValue = v }
        if let v = profile["title"] as? String {
            let t = v.lowercased().replacingOccurrences(of: ".", with: "") + "."
            if let i = ["mr.", "ms.", "mrs.", "other"].firstIndex(of: t) { fTitle.selectItem(at: i) }
        }
        if let v = profile["dobMonth"] as? String { fDobM.stringValue = v }
        if let v = profile["dobDay"] as? String { fDobD.stringValue = v }
        if let v = profile["dobYear"] as? String { fDobY.stringValue = v }
        if let v = profile["password"] as? String { fPass.stringValue = v }
        if let v = profile["street"] as? String { fStreet.stringValue = v }
        if let v = profile["city"] as? String { fCity.stringValue = v }
        if let v = profile["state"] as? String, let i = states.firstIndex(of: v.uppercased()) { fState.selectItem(at: i) }
        if let v = profile["zip"] as? String { fZip.stringValue = v }
        if let v = profile["country"] as? String { fCountry.stringValue = v }
        if let d = try? Data(contentsOf: root.appendingPathComponent("settings.json")),
           let j = try? JSONSerialization.jsonObject(with: d) as? [String: Any] {
            if let prof = j["profile"] as? [String: Any] { canvas.keepCheck.state = (prof["keepRunningAfterSignup"] as? Bool == false) ? .off : .on }
            if let batch = j["batch"] as? [String: Any] { canvas.tileCheck.state = (batch["tile"] as? Bool == true) ? .on : .off }
        } else { canvas.keepCheck.state = .on }

        if let d = try? Data(contentsOf: root.appendingPathComponent("settings.json")),
           let j = try? JSONSerialization.jsonObject(with: d) as? [String: Any] {
            if let v = j["vision"] as? [String: Any] {
                if let t = v["token"] as? String { visionToken = t }
                if let lb = v["localBase"] as? String { visionLocalBase = lb }
                if let ab = v["apiBase"] as? String { visionApiBase = ab }
                if let fn = v["folderName"] as? String { visionFolderName = fn }
            }
            if let z = j["zerofraud"] as? [String: Any], let k = z["apiKey"] as? String { zfKey = k }
        }
        if let d = try? Data(contentsOf: root.appendingPathComponent("settings.json")),
           let j = try? JSONSerialization.jsonObject(with: d) as? [String: Any],
           let proxy = j["proxy"] as? [String: Any], let list = proxy["list"] as? [[String: Any]] {
            var lines = [String]()
            for p in list {
                let n = p["name"] as? String ?? "proxy"
                let h = p["host"] as? String ?? ""
                let pt = p["port"] as? Int ?? 1080
                let u = p["username"] as? String ?? ""
                let pw = p["password"] as? String ?? ""
                lines.append("\(n)|\(h):\(pt):\(u):\(pw)")
            }
            canvas.proxiesBox.tv.string = lines.joined(separator: "\n")
        }
        // remembered menu inputs win over profile.json / settings.json defaults
        _ = loadUiState()
        lastCardsText = canvas.cardsBox.tv.string
        lastUiSaved = ""
    }

    func parseProxies() -> [[String: Any]] {
        return parseProxyLines(canvas.proxiesBox.tv.string)
    }

    func parseEmails() -> [String] {
        canvas.emailsBox.tv.string.split(separator: "\n").map { $0.trimmingCharacters(in: .whitespaces) }.filter { $0.contains("@") }
    }

    func detailsJSON(email: String) -> String? {
        let d: [String: Any] = [
            "firstName": fFirst.stringValue, "lastName": fLast.stringValue,
            "title": (fTitle.titleOfSelectedItem ?? "Mr.").replacingOccurrences(of: ".", with: ""),
            "dobMonth": fDobM.stringValue, "dobDay": fDobD.stringValue, "dobYear": fDobY.stringValue,
            "password": fPass.stringValue, "street": fStreet.stringValue, "city": fCity.stringValue,
            "state": fState.titleOfSelectedItem ?? "TX", "zip": fZip.stringValue, "country": fCountry.stringValue,
            "email": email, "phone": "",
        ]
        guard let j = try? JSONSerialization.data(withJSONObject: d) else { return nil }
        return String(data: j, encoding: .utf8)
    }

    func saveProxiesToSettings(_ proxies: [[String: Any]]) {
        let url = root.appendingPathComponent("settings.json")
        guard let data = try? Data(contentsOf: url), var j = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return }
        var proxy = j["proxy"] as? [String: Any] ?? [:]
        proxy["list"] = proxies
        proxy["rotate"] = false
        if let first = proxies.first, let n = first["name"] as? String { proxy["active"] = n }
        j["proxy"] = proxy
        if let out = try? JSONSerialization.data(withJSONObject: j, options: [.prettyPrinted]) { try? out.write(to: url) }
    }

    // MARK: log

    func appendLog(_ line: String, tag: Int? = nil) {
        let prefix = tag.map { "#\($0) " } ?? ""
        var color = C.text
        let low = line.lowercased()
        if low.contains("goal") { color = C.accent }
        else if low.contains("error") || low.contains("fail") || low.contains("blocked") { color = C.danger }
        else if low.contains("captcha") || low.contains("warn") || low.contains("retry") || low.contains("stayed") { color = C.warn }
        else if low.contains("proxy") || low.contains("verified") || low.contains("skipped") { color = C.muted }
        let df = DateFormatter(); df.dateFormat = "HH:mm:ss"
        let full = NSMutableAttributedString(string: "\(df.string(from: Date())) ", attributes: [.font: NSFont.monospacedSystemFont(ofSize: 11, weight: .regular), .foregroundColor: C.muted])
        if !prefix.isEmpty { full.append(NSAttributedString(string: prefix, attributes: [.font: NSFont.monospacedSystemFont(ofSize: 11, weight: .semibold), .foregroundColor: C.accent])) }
        full.append(NSAttributedString(string: line + "\n", attributes: [.font: NSFont.monospacedSystemFont(ofSize: 11, weight: .regular), .foregroundColor: color]))
        canvas.logBox.append(full)
    }

    // MARK: actions

    @objc func testProxies() {
        let proxies = parseProxies()
        guard !proxies.isEmpty else { appendLog("no proxies to test"); return }
        appendLog("testing \(proxies.count) proxy(ies) …")
        guard let j = try? JSONSerialization.data(withJSONObject: proxies), let js = String(data: j, encoding: .utf8) else { return }
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/usr/bin/env")
        p.arguments = ["node", "tools/proxy-test.mjs", js]
        p.currentDirectoryURL = root
        let out = Pipe(); p.standardOutput = out
        var buf = ""
        var okCount = 0, badCount = 0
        out.fileHandleForReading.readabilityHandler = { h in
            let d = h.availableData
            if d.isEmpty { return }
            buf += String(data: d, encoding: .utf8) ?? ""
            while let nl = buf.firstIndex(of: "\n") {
                let line = String(buf[..<nl]); buf = String(buf[buf.index(after: nl)...])
                if let r = line.range(of: "RESULT "), let jd = String(line[r.upperBound...]).data(using: .utf8),
                   let o = try? JSONSerialization.jsonObject(with: jd) as? [String: Any] {
                    let name = o["name"] as? String ?? "proxy"
                    if (o["ok"] as? Bool) == true {
                        okCount += 1
                        DispatchQueue.main.async { self.appendLog("PROXY \(name)  ok  \(o["ip"] ?? "") · \(o["city"] ?? ""), \(o["region"] ?? "") · \(o["ms"] ?? 0)ms") }
                    } else {
                        badCount += 1
                        DispatchQueue.main.async { self.appendLog("PROXY \(name)  \(o["error"] ?? "dead")") }
                    }
                }
            }
            DispatchQueue.main.async {
                self.proxyBadge.stringValue = "proxies  ● \(okCount) ok  ● \(badCount) dead"
                self.proxyBadge.textColor = badCount > 0 ? C.warn : C.accent
                if let bf = self.proxyBadge.font {
                    let bw = textWidth(self.proxyBadge.stringValue, font: bf) + 4
                    self.proxyBadge.frame = NSRect(x: self.canvas.bounds.width - 16 - bw, y: 14, width: bw, height: lineHeight(bf))
                }
            }
        }
        p.terminationHandler = { _ in out.fileHandleForReading.readabilityHandler = nil }
        try? p.run()
    }

    // MARK: queue (sequential / parallel, quantity, email prompts)

    var plannedEmails: [String?] = []
    var nextSlot = 0
    var totalSlots = 0
    var activeCount = 0
    var sequentialMode = false
    var pendingEmails: [String] = []
    var cooldownUntil: TimeInterval = 0
    var cooldownTimer: Timer?
    var cooldownLogged = false
    var lastVisionLaunch: TimeInterval = 0
    var visionWatchdog: Timer?
    var proxies: [[String: Any]] = []

    func promptText(_ title: String, message: String, placeholder: String) -> String? {
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = message
        alert.addButton(withTitle: "OK")
        alert.addButton(withTitle: "Cancel")
        let f = Field(placeholder)
        f.frame = NSRect(x: 0, y: 0, width: 360, height: 30)
        alert.accessoryView = f
        alert.window.initialFirstResponder = f.inner
        let r = alert.runModal()
        let v = f.stringValue.trimmingCharacters(in: .whitespaces)
        return r == .alertFirstButtonReturn && !v.isEmpty ? v : nil
    }

    func applicationWillTerminate(_ n: Notification) { saveUiState(force: true) }

    func syncAddrDim() {
        let dim = canvas.addrCheck.state == .on
        fStreet.setDimmed(dim); fCity.setDimmed(dim); fZip.setDimmed(dim); fCountry.setDimmed(dim)
        fState.isEnabled = !dim
        fState.alphaValue = dim ? 0.42 : 1.0
    }

    @objc func toggleAddrMode() { syncAddrDim(); saveUiState() }

    func zfQuickEmail() -> String? {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/usr/bin/env")
        p.arguments = ["node", "tools/zf.mjs", "quick"]
        p.currentDirectoryURL = root
        let out = Pipe(); p.standardOutput = out; p.standardError = out
        try? p.run()
        let d = out.fileHandleForReading.readDataToEndOfFile()
        p.waitUntilExit()
        let s = String(data: d, encoding: .utf8) ?? ""
        if let r = s.range(of: "ADDRESS ") {
            let addr = String(s[r.upperBound...].split(separator: "\n").first ?? "")
            if !addr.isEmpty { zfEmails.insert(addr) }
            return addr.isEmpty ? nil : addr
        }
        return nil
    }

    func recordEmail(_ email: String) {
        let df = DateFormatter(); df.dateFormat = "yyyy-MM-dd HH:mm:ss"
        let pass = fPass.stringValue
        let src = zfEmails.contains(email) ? "zerofraud" : "manual"
        let line = "\(df.string(from: Date())) | \(email) | \(pass) | \(src)\n"
        let url = root.appendingPathComponent("emails.txt")
        if let d = line.data(using: .utf8) {
            if let h = try? FileHandle(forWritingTo: url) {
                h.seekToEndOfFile(); h.write(d); try? h.close()
            } else { try? d.write(to: url) }
        }
    }

    func zfWaitLink(_ sr: SessionRun) {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/usr/bin/env")
        p.arguments = ["node", "tools/zf.mjs", "wait-link", sr.email, "150"]
        p.currentDirectoryURL = root
        let out = Pipe(); p.standardOutput = out; p.standardError = out
        var buf = ""
        out.fileHandleForReading.readabilityHandler = { [weak self] h in
            let d = h.availableData
            if d.isEmpty { return }
            buf += String(data: d, encoding: .utf8) ?? ""
            while let nl = buf.firstIndex(of: "\n") {
                let line = String(buf[..<nl]); buf = String(buf[buf.index(after: nl)...])
                DispatchQueue.main.async {
                    if let r = line.range(of: "LINK ") {
                        let link = String(line[r.upperBound...]).trimmingCharacters(in: .whitespaces)
                        sr.stdin?.write((link + "\n").data(using: .utf8)!)
                        sr.row.showLink = false
                        sr.row.statusL.stringValue = "link sent (zerofraud)"
                        sr.row.statusL.textColor = C.accent
                        self?.appendLog("zerofraud link delivered for \(sr.email)", tag: sr.idx)
                    } else if line.hasPrefix("ERR ") {
                        self?.appendLog("zerofraud: \(line)", tag: sr.idx)
                        self?.respawnAfterNoLink(sr)   // verification link never arrived → close+delete + fresh mailbox (no modal prompt)
                    }
                }
            }
        }
        p.terminationHandler = { _ in out.fileHandleForReading.readabilityHandler = nil }
        try? p.run()
    }

    @objc func activeToggleChanged() {
        saveUiState()
        canvas.needsLayout = true
        refreshActiveAccounts()
    }

    func refreshActiveAccounts() {
        guard canvas.activeToggle.state == .on else {
            if !canvas.activeBox.tv.string.isEmpty { canvas.activeBox.tv.string = "" }
            return
        }
        let url = URL(string: visionLocalBase + "/list")!
        var req = URLRequest(url: url); req.setValue(visionToken, forHTTPHeaderField: "X-Token"); req.timeoutInterval = 3
        URLSession.shared.dataTask(with: req) { [weak self] data, _, _ in
            guard let self = self else { return }
            guard let data = data, let j = try? JSONSerialization.jsonObject(with: data) as? [String: Any], let profs = j["profiles"] as? [[String: Any]] else {
                DispatchQueue.main.async { self.canvas.activeBox.tv.string = "(vision api unreachable)" }
                return
            }
            if profs.isEmpty { DispatchQueue.main.async { self.canvas.activeBox.tv.string = "no active accounts" }; return }
            if self.profileNamesCache.isEmpty || Date().timeIntervalSince(self.lastProfileFetch) > 30 {
                self.fetchProfileNames { self.renderActive(profs) }
            } else { self.renderActive(profs) }
        }.resume()
    }

    func fetchProfileNames(_ done: @escaping () -> Void) {
        guard let u = URL(string: visionApiBase + "/folders") else { done(); return }
        var r = URLRequest(url: u); r.setValue(visionToken, forHTTPHeaderField: "x-token"); r.timeoutInterval = 6
        URLSession.shared.dataTask(with: r) { [weak self] data, _, _ in
            guard let self = self, let data = data, let j = try? JSONSerialization.jsonObject(with: data) as? [String: Any], let folders = j["data"] as? [[String: Any]] else { done(); return }
            let fid = folders.first(where: { ($0["folder_name"] as? String) == self.visionFolderName })?["id"] as? String ?? ""
            guard !fid.isEmpty, let u2 = URL(string: self.visionApiBase + "/folders/" + fid + "/profiles") else { done(); return }
            var r2 = URLRequest(url: u2); r2.setValue(self.visionToken, forHTTPHeaderField: "x-token"); r2.timeoutInterval = 8
            URLSession.shared.dataTask(with: r2) { d2, _, _ in
                if let d2 = d2, let j2 = try? JSONSerialization.jsonObject(with: d2) as? [String: Any],
                   let items = (j2["data"] as? [String: Any])?["items"] as? [[String: Any]] {
                    var m: [String: String] = [:]
                    for p in items { if let id = p["id"] as? String, let nm = p["profile_name"] as? String { m[id] = nm } }
                    DispatchQueue.main.async { self.profileNamesCache = m; self.lastProfileFetch = Date() }
                }
                done()
            }.resume()
        }.resume()
    }

    func renderActive(_ profs: [[String: Any]]) {
        DispatchQueue.main.async {
            var lines: [String] = []
            for p in profs {
                let pid = p["profile_id"] as? String ?? ""
                let nm = self.profileNamesCache[pid] ?? String(pid.prefix(8)) + "…"
                let port = p["port"] ?? ""
                lines.append("● \(nm)\n    cdp :\(port)")
            }
            self.canvas.activeBox.tv.string = lines.joined(separator: "\n")
        }
    }

    /// card declined → close + delete the profile and start a brand new session
    /// Spawn a replacement session — in sequential ("one at a time") mode queue it if something is already running.
    func spawnNewSession(_ email: String) {
        if sequentialMode && activeCount > 0 {
            pendingEmails.append(email)
            appendLog("queued new session for \(email) (one at a time)")
            return
        }
        if sequentialMode && cooldownUntil > Date.now.timeIntervalSince1970 {
            pendingEmails.append(email)
            launchNext()
            return
        }
        totalSlots += 1
        beginSession(sessions.count, email)
    }

    /// zerofraud never delivered the verification link → close + delete THIS session and start a fresh one (new mailbox).
    func respawnAfterNoLink(_ sr: SessionRun) {
        if stoppedByUser { return }
        appendLog("verification link not received for \(sr.email) — closing + deleting the session, starting a new one", tag: sr.idx)
        sr.proc?.terminate()
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/usr/bin/env")
        p.arguments = ["node", "tools/close-profile.mjs", sr.email]
        p.currentDirectoryURL = root
        let out = Pipe(); p.standardOutput = out; p.standardError = out
        p.terminationHandler = { [weak self] _ in
            DispatchQueue.main.async {
                guard let self = self else { return }
                if let old = self.sessions.firstIndex(where: { $0.email == sr.email }) {
                    self.sessions.remove(at: old)
                }
                self.canvas.clearRows()
                for s2 in self.sessions { if let r = s2.row { self.canvas.addRow(r) } }
                var newEmail: String? = nil
                if !self.zfKey.isEmpty {
                    newEmail = self.zfQuickEmail()
                    if let e = newEmail { self.appendLog("zerofraud mailbox → \(e)") }
                }
                guard let em = newEmail else { self.appendLog("respawn skipped (no zerofraud mailbox)"); return }
                self.spawnNewSession(em)
            }
        }
        try? p.run()
    }

    func respawnAfterDecline(_ sr: SessionRun) {
        if stoppedByUser { return }
        if sr.hasPurchased {
            // bought at least once -> the session/window stays open forever; a rebuy decline is left for you to handle manually
            if sr.cardDeclinedReal { removeAttemptedCard(tag: sr.idx) } else { keepAttemptedCard(tag: sr.idx) }
            appendLog(sr.cardDeclinedReal ? "rebuy declined — card removed, window left open for you to finish manually" : "card not submitted — window stays open for you", tag: sr.idx)
            sr.cardDeclinedReal = false
            sr.isDone = true
            sr.row.statusL.stringValue = String(format: "DONE ✓ · SC %.2f", sr.topupSC); sr.row.statusL.textColor = C.accent
            untrackGoal(sr.email)
            appendLog("session DONE — card declined — automation has no control over it any more; window stays open", tag: sr.idx)
            if sr.counted { activeCount = max(0, activeCount - 1); sr.counted = false }
            updateBanner()
            return   // DONE — the backend continues with a new session + next card
        }
        if !sr.cardDeclinedReal {
            keepAttemptedCard(tag: sr.idx)
            appendLog("card not submitted — restarting profile & resuming \(sr.email) with the same card", tag: sr.idx)
            restartAndResume(sr)
            return
        }
        removeAttemptedCard(tag: sr.idx)
        appendLog("card declined — closing + deleting \(sr.email) and starting a new session", tag: sr.idx)
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/usr/bin/env")
        p.arguments = ["node", "tools/close-profile.mjs", sr.email]
        p.currentDirectoryURL = root
        let out = Pipe(); p.standardOutput = out; p.standardError = out
        p.terminationHandler = { [weak self] _ in
            DispatchQueue.main.async {
                guard let self = self else { return }
                var newEmail: String? = nil
                if !self.zfKey.isEmpty { newEmail = self.zfQuickEmail(); if let e = newEmail { self.appendLog("zerofraud mailbox → \(e)") } }
                if newEmail == nil { newEmail = self.promptText("New session", message: "The last card declined and the session was reset.\nEnter an email for the new session:", placeholder: "name@example.com") }
                guard let em = newEmail else { self.appendLog("restart skipped"); return }
                self.spawnNewSession(em)
            }
        }
        try? p.run()
    }

    func registerGoal(_ sr: SessionRun) {
        let st = root.appendingPathComponent("state/\(sr.email.replacingOccurrences(of: "/", with: "_")).json")
        guard let d = try? Data(contentsOf: st), let j = try? JSONSerialization.jsonObject(with: d) as? [String: Any],
              let pid = j["profileId"] as? String else { return }
        goalWindows[pid] = sr.email
        appendLog("session #\(sr.idx) at goal — will respawn a new session when its window is closed", tag: sr.idx)
    }

    func hasQueuedRebuy(_ email: String) -> Bool {
        guard let d = try? Data(contentsOf: root.appendingPathComponent("rebuy-queue.json")),
              let arr = try? JSONSerialization.jsonObject(with: d) as? [[String: Any]] else { return false }
        return arr.contains { ($0["email"] as? String) == email }
    }

    func pollClosedWindows() {
        if stoppedByUser { return }
        if goalWindows.isEmpty { return }
        let snapshot = goalWindows
        let url = URL(string: visionLocalBase + "/list")!
        var req = URLRequest(url: url)
        req.setValue(visionToken, forHTTPHeaderField: "X-Token")
        req.timeoutInterval = 3
        URLSession.shared.dataTask(with: req) { [weak self] data, _, _ in
            guard let self = self, let data = data,
                  let j = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let profs = j["profiles"] as? [[String: Any]] else { return }
            let running = Set(profs.compactMap { $0["profile_id"] as? String })
            DispatchQueue.main.async {
                for (pid, email) in snapshot where !running.contains(pid) {
                    // the backend worker restarts the profile (proxy switch / next rebuy) — that is NOT the user closing the
                    // window: keep the goal watch and don't spawn a parallel session while a rebuy is queued for this email
                    if self.hasQueuedRebuy(email) {
                        self.appendLog("window closed for \(email) — backend rebuy queued → keep watching (no new session)")
                        continue
                    }
                    self.goalWindows.removeValue(forKey: pid)
                    // mark the finished row as closed
                    if let sr = self.sessions.first(where: { $0.email == email && $0.row.statusL.stringValue.contains("GOAL") }) {
                        sr.row.statusL.stringValue = "window closed ✓"
                        sr.row.statusL.textColor = C.muted
                    }
                    self.appendLog("window closed for \(email) -> starting a new session")
                    var newEmail: String? = nil
                    if !self.zfKey.isEmpty {
                        newEmail = self.zfQuickEmail()
                        if let e = newEmail { self.appendLog("zerofraud mailbox → \(e)") }
                    }
                    if newEmail == nil {
                        newEmail = self.promptText("New session", message: "The previous session finished and its window was closed.\nEnter an email for the next session:", placeholder: "name@example.com")
                    }
                    guard let newEmail = newEmail else { self.appendLog("respawn skipped"); return }
                    if self.proxies.isEmpty { self.proxies = self.parseProxies() }
                    self.spawnNewSession(newEmail)
                }
            }
        }.resume()
    }

    func isProfileRunning(_ pid: String) -> Bool {
        // quick synchronous helper used only when respawn is disabled
        let url = URL(string: visionLocalBase + "/list")!
        var req = URLRequest(url: url)
        req.setValue(visionToken, forHTTPHeaderField: "X-Token")
        var out = false
        let sem = DispatchSemaphore(value: 0)
        URLSession.shared.dataTask(with: req) { data, _, _ in
            if let data = data, let j = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
               let profs = j["profiles"] as? [[String: Any]] {
                out = profs.contains { ($0["profile_id"] as? String) == pid }
            }
            sem.signal()
        }.resume()
        _ = sem.wait(timeout: .now() + 2.5)
        return out
    }

    @objc func startSessions() {
        saveUiState(force: true)
        for sr in sessions { sr.proc?.terminate() }   // don't leave old children running unmanaged
        stoppedByUser = false
        let emails = parseEmails()
        proxies = parseProxies()
        guard !proxies.isEmpty else { appendLog("add at least one proxy"); return }
        saveProxiesToSettings(proxies)

        let qtyRaw = Int(canvas.qtyField.stringValue.trimmingCharacters(in: .whitespaces)) ?? 0
        sequentialMode = canvas.seqCheck.state == .on
        totalSlots = qtyRaw > 0 ? qtyRaw : max(emails.count, 1)
        if !sequentialMode && totalSlots > 4 {
            appendLog("parallel mode capped to 4 sessions (CPU safety) — asked for \(totalSlots)")
            totalSlots = 4
        }
        plannedEmails = (0..<totalSlots).map { $0 < emails.count ? emails[$0] : nil }
        nextSlot = 0
        activeCount = 0
        pendingEmails.removeAll()
        cooldownTimer?.invalidate(); cooldownUntil = 0; cooldownLogged = false

        canvas.clearRows()
        sessions.removeAll()
        manualControl = false
        appendLog("starting \(totalSlots) session(s) \(sequentialMode ? "one at a time" : "in parallel")")
        launchNext()
    }

    func launchNext() {
        if stoppedByUser { return }
        if sequentialMode && activeCount > 0 { return }
        let now = Date.now.timeIntervalSince1970
        if sequentialMode && cooldownUntil > now {
            if !cooldownLogged { cooldownLogged = true; appendLog("cooldown \(Int(cooldownUntil - now))s before next session") }
            cooldownTimer?.invalidate()
            cooldownTimer = Timer.scheduledTimer(withTimeInterval: min(5, max(0.5, cooldownUntil - now)), repeats: false) { [weak self] _ in
                DispatchQueue.main.async { self?.launchNext() }
            }
            return
        }
        if nextSlot >= totalSlots {
            if let e = pendingEmails.first {
                pendingEmails.removeFirst()
                totalSlots += 1
                nextSlot += 1                 // keep nextSlot in step with the grown totalSlots (was → index crash)
                beginSession(sessions.count, e)
            }
            return
        }
        let i = nextSlot
        let planned: String? = i < plannedEmails.count ? plannedEmails[i] : nil   // bounds-safe (list can be shorter)
        if let email = planned {
            nextSlot += 1
            beginSession(i, email)
            if sequentialMode {
                launchNext()
            } else if nextSlot < totalSlots {
                // parallel: stagger the second session ~15 s
                DispatchQueue.main.asyncAfter(deadline: .now() + 15) { [weak self] in self?.launchNext() }
            }
        } else {
            nextSlot += 1
            // no email in the box: zerofraud quick mailbox if a key is configured, else popup
            var em: String? = nil
            if !zfKey.isEmpty {
                em = zfQuickEmail()
                if let e = em { appendLog("zerofraud mailbox → \(e)") } else { appendLog("zerofraud quick mailbox failed — falling back to prompt") }
            }
            if em == nil {
                em = promptText("Email for session #\(i + 1)", message: "Paste the email address for this session (leave empty to skip).", placeholder: "name@example.com")
            }
            if let e = em { beginSession(i, e) } else { appendLog("session #\(i) skipped (no email)") }
            launchNext()
        }
    }

    func cardRotationLabel() -> String {
        let n = parseCardsForEnv().count
        let cur = cardRotationNext()
        return n > 0 ? "card \((cur % n) + 1)/\(n)" : "no cards"
    }

    func cardRotationNext() -> Int {
        let f = root.appendingPathComponent("card-rotation.json")
        if let d = try? Data(contentsOf: f), let j = try? JSONSerialization.jsonObject(with: d) as? [String: Any], let n = j["next"] as? Int { return n }
        return 0
    }

    /** Round-robin: each session gets ONE card, advancing the rotation on every new session (so a decline → new session uses the next card). */
    func pickCardForSession(_ cards: [[String: Any]]) -> [String: Any]? {
        guard !cards.isEmpty else { return nil }
        let next = cardRotationNext()
        let idx = ((next % cards.count) + cards.count) % cards.count
        if let num = cards[idx]["number"] as? String {
            let f = root.appendingPathComponent("card-rotation.json")
            try? JSONSerialization.data(withJSONObject: ["next": next + 1, "last": "•••• " + String(num.suffix(4)), "lastNumber": num]).write(to: f)
        }
        return cards[idx]
    }

    /// Parse `[sc] balance 105.00 SC ...` log lines for the header SC counter.
    /// `[topup] +105.00 SC — total topped up 105.00 SC` / `[done] ... topped up 105.00 SC` → topped-up SC amount.
    func parseTopup(_ line: String) -> Double? {
        guard line.contains("[topup]") || line.contains("[done]") else { return nil }
        guard let r = line.range(of: "topped up ") else { return nil }
        let rest = line[r.upperBound...].trimmingCharacters(in: .whitespaces)
        let numStr = rest.prefix { "0123456789.,".contains($0) }
        return Double(numStr.replacingOccurrences(of: ",", with: ""))
    }

    /// DONE session -> automation has no control over it any more: stop watching its window.
    func untrackGoal(_ email: String) {
        let st = root.appendingPathComponent("state/\(email.replacingOccurrences(of: "/", with: "_")).json")
        guard let d = try? Data(contentsOf: st), let j = try? JSONSerialization.jsonObject(with: d) as? [String: Any],
              let pid = j["profileId"] as? String else { return }
        goalWindows.removeValue(forKey: pid)
    }

    func parseScBalance(_ line: String) -> Double? {
        guard line.contains("[sc] balance"), let r = line.range(of: "balance ") else { return nil }
        let rest = line[r.upperBound...]
        guard let end = rest.range(of: " SC") else { return nil }
        return Double(rest[..<end.lowerBound].trimmingCharacters(in: .whitespaces))
    }

    /// rebuy-queue.json is OWNED by the backend (lib/rebuy.mjs + rebuy-worker.mjs). The GUI only reads it for display.
    func loadRebuyQueue() -> [[String: Any]] {
        guard let d = try? Data(contentsOf: root.appendingPathComponent("rebuy-queue.json")),
              let arr = try? JSONSerialization.jsonObject(with: d) as? [[String: Any]] else { return [] }
        // stale entries (fireAt passed long ago while nothing was running) must not resurrect an old account
        let cutoff = Date().timeIntervalSince1970 - 1800
        return arr.filter { e in
            if e["claimedBy"] != nil { return true }
            return ((e["fireAt"] as? Double) ?? 0) >= cutoff
        }
    }

    func restoreRebuyQueue() {
        for e in loadRebuyQueue() {
            guard let em = e["email"] as? String else { continue }
            let fireAt = (e["fireAt"] as? Double) ?? Date().timeIntervalSince1970
            var sr = sessions.first(where: { $0.email == em })
            if sr == nil {
                let idx = (e["idx"] as? Int) ?? sessions.count
                let nsr = SessionRun(email: em, idx: idx)
                let row = SessionRow(email: em, idx: idx, target: self, action: #selector(sendLink(_:)))
                nsr.row = row
                sessions.append(nsr)
                canvas.addRow(row)
                sr = nsr
            }
            guard let srr = sr else { continue }
            srr.rebuyAt = fireAt
            let remain = max(0, fireAt - Date().timeIntervalSince1970)
            appendLog("backend rebuy queued for \(em) in \(Int(remain))s (worker fires it — no GUI needed)")
        }
    }

    /// After a successful purchase the BACKEND queues + fires the 5-minute rebuy (lib/rebuy.mjs → rebuy-worker.mjs).
    /// The GUI is only the frontend: it mirrors rebuy-queue.json for display and never fires rebuys itself.
    func scheduleRebuy(_ sr: SessionRun) {
        sr.rebuyTimer?.invalidate()
        sr.rebuyTimer = nil
        if let q = loadRebuyQueue().first(where: { ($0["email"] as? String) == sr.email }), let at = q["fireAt"] as? Double {
            sr.rebuyAt = at
            let remain = max(0, at - Date().timeIntervalSince1970)
            appendLog("purchase successful — backend rebuy queued in \(Int(remain))s (window stays open, next card)", tag: sr.idx)
        } else {
            sr.rebuyAt = nil
            appendLog("purchase successful — window stays open (no backend rebuy queued)", tag: sr.idx)
        }
    }

    func fireRebuy(_ sr: SessionRun) {
        guard !stoppedByUser else { return }
        sr.rebuyTimer = nil
        sr.rebuyAt = nil
        let cards = parseCardsForEnv()
        guard canvas.buyCardsCheck.state == .on, !cards.isEmpty else {
            appendLog("rebuy skipped — no cards left in the list (window left open)", tag: sr.idx)
            return
        }
        if sequentialMode && activeCount > 0 {
            // one at a time: wait for the current session to yield before starting the rebuy
            sr.rebuyTimer = Timer.scheduledTimer(withTimeInterval: 12, repeats: false) { [weak self] _ in
                DispatchQueue.main.async { self?.fireRebuy(sr) }
            }
            return
        }
        appendLog("5-minute timer done — buying the $99.99 package again (next card)", tag: sr.idx)
        if !sr.counted { activeCount += 1; sr.counted = true }
        updateBanner()
        resumeOne(sr, wasAuto: true, nextCard: true, rebuy: true)
    }

    /// Restart the Vision browser (fresh proxy connections) and resume the same session (same account, same card).
    func restartAndResume(_ sr: SessionRun, switchProxy: Bool = false) {
        if stoppedByUser { return }
        appendLog(switchProxy ? "restarting Vision profile on ANOTHER proxy (connection failed) and resuming \(sr.email) …" : "restarting Vision profile (fresh proxy) and resuming \(sr.email) …", tag: sr.idx)
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/usr/bin/env")
        p.arguments = ["node", "tools/restart-profile.mjs", sr.email] + (switchProxy ? ["--switch-proxy"] : [])
        p.currentDirectoryURL = root
        var renv = ProcessInfo.processInfo.environment
        if switchProxy { renv["CC_SWITCH_PROXY"] = "1" }
        p.environment = renv
        let out = Pipe(); p.standardOutput = out; p.standardError = out
        out.fileHandleForReading.readabilityHandler = { [weak self] h in
            let d = h.availableData
            guard !d.isEmpty, let t = String(data: d, encoding: .utf8) else { return }
            DispatchQueue.main.async { for line in t.split(separator: "\n") { self?.appendLog(String(line), tag: sr.idx) } }
        }
        p.terminationHandler = { [weak self] _ in
            out.fileHandleForReading.readabilityHandler = nil
            DispatchQueue.main.async { self?.resumeOne(sr, wasAuto: true) }
        }
        try? p.run()
    }

    /// Last card used by the rotation (so a resumed session reuses the same card instead of advancing).
    func lastAttemptedCard(_ cards: [[String: Any]]) -> [String: Any]? {
        let f = root.appendingPathComponent("card-rotation.json")
        guard let d = try? Data(contentsOf: f), let j = try? JSONSerialization.jsonObject(with: d) as? [String: Any],
              let num = j["lastNumber"] as? String, !num.isEmpty else { return nil }
        return cards.first { (($0["number"] as? String) ?? "") == num }
    }

    /// Technical failure (no form / no button / timeout) — keep the card in the list and point the rotation back at it.
    func keepAttemptedCard(tag: Int? = nil) {
        let f = root.appendingPathComponent("card-rotation.json")
        guard let d = try? Data(contentsOf: f), let j = try? JSONSerialization.jsonObject(with: d) as? [String: Any],
              let num = j["lastNumber"] as? String, !num.isEmpty else { return }
        let lines = canvas.cardsBox.tv.string.split(separator: "\n").map { String($0).trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
        var idx = -1
        for (i, l) in lines.enumerated() {
            let first = l.split(separator: "|").first.map(String.init) ?? ""
            if first.filter({ $0.isNumber }) == num { idx = i; break }
        }
        guard idx >= 0 else { return }
        try? JSONSerialization.data(withJSONObject: ["next": idx, "last": "•••• " + String(num.suffix(4)), "lastNumber": num]).write(to: f)
        appendLog("card •••• \(String(num.suffix(4))) not declined — kept in list, next session retries the same card", tag: tag)
    }

    /// Remove the card that was just attempted from the Cards list (each card is used once); next pointer lands on the following card.
    func removeAttemptedCard(tag: Int? = nil) {
        let f = root.appendingPathComponent("card-rotation.json")
        guard let d = try? Data(contentsOf: f), let j = try? JSONSerialization.jsonObject(with: d) as? [String: Any],
              let num = j["lastNumber"] as? String, !num.isEmpty else { return }
        let lines = canvas.cardsBox.tv.string.split(separator: "\n").map { String($0).trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
        var removedIdx = -1
        var kept: [String] = []
        for l in lines {
            let first = l.split(separator: "|").first.map(String.init) ?? ""
            let digits = first.filter { $0.isNumber }
            if removedIdx < 0 && digits == num { removedIdx = kept.count; continue }
            kept.append(l)
        }
        guard removedIdx >= 0 else { return }
        canvas.cardsBox.tv.string = kept.joined(separator: "\n")
        canvas.setCardsCount(kept.count)
        let newNext = kept.isEmpty ? 0 : (removedIdx % kept.count)
        try? JSONSerialization.data(withJSONObject: ["next": newNext]).write(to: f)
        saveUiState(force: true)
        appendLog("card •••• \(String(num.suffix(4))) used → removed from list (\(kept.count) left)", tag: tag)
    }

    func checkBalances(tag: Int? = nil) {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/usr/bin/env")
        p.arguments = ["node", "tools/check-balances.mjs"]
        p.currentDirectoryURL = root
        let out = Pipe(); p.standardOutput = out; p.standardError = out
        out.fileHandleForReading.readabilityHandler = { [weak self] h in
            let d = h.availableData
            guard !d.isEmpty, let t = String(data: d, encoding: .utf8) else { return }
            DispatchQueue.main.async {
                for line in t.split(separator: "\n") { self?.appendLog(String(line), tag: tag) }
            }
        }
        p.terminationHandler = { _ in out.fileHandleForReading.readabilityHandler = nil }
        try? p.run()
    }

    func beginSession(_ i: Int, _ email: String) {
        checkBalances(tag: i)
        recordEmail(email)
        let sr = SessionRun(email: email, idx: i)
        let row = SessionRow(email: email, idx: i, target: self, action: #selector(sendLink(_:)))
        sr.row = row
        sessions.append(sr)
        canvas.addRow(row)
        guard let dj = detailsJSON(email: email) else { return }
        let proxyName = proxies.isEmpty ? "proxy1" : (proxies[i % proxies.count]["name"] as? String ?? "proxy1")
        appendLog("session #\(i) → \(email) | proxy \(proxyName)", tag: i)
        activeCount += 1
        sr.counted = true
        // next session in sequential mode waits a random 30–90 s (human velocity)
        let cdEnv = Double(ProcessInfo.processInfo.environment["CC_COOLDOWN_SECONDS"] ?? "")
        let cd = cdEnv ?? Double(30 + Int.random(in: 0...60))
        cooldownUntil = Date.now.timeIntervalSince1970 + max(0, cd)
        cooldownLogged = false
        updateBanner()
        runSession(sr, details: dj, proxy: proxyName, idx: i, of: totalSlots)
    }

    var manualControl = false

    func updateBanner() {
        if activeCount <= 0 { manualControl = false }
        let kind = activeCount <= 0 ? "idle" : (manualControl ? "manual" : "active")
        canvas.setBanner(kind, active: activeCount)
    }

    func sessionFinished(_ sr: SessionRun, _ status: Int32) {
        if sr.counted { activeCount = max(0, activeCount - 1); sr.counted = false }
        updateBanner()
        if sequentialMode { launchNext() }
    }

    func runSession(_ sr: SessionRun, details: String, proxy: String, idx: Int, of n: Int) {
        sr.row.statusL.stringValue = "starting…"
        sr.row.statusL.textColor = C.muted
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/usr/bin/env")
        p.arguments = ["node", "signup.mjs", "--details", details, "--proxy", proxy, "--slot", "\(idx)", "--slots", "\(n)", "--tile", canvas.tileCheck.state == .on ? "1" : "0", "--keep-open", canvas.keepCheck.state == .on ? "1" : "0"]
        p.currentDirectoryURL = root
        var env = ProcessInfo.processInfo.environment
        env["CC_NEW_NUMBER"] = "1"
        env["CC_MANUAL_ADDRESS"] = "0"
        env["CC_CARD_BILLING"] = canvas.addrCheck.state == .on ? "1" : "0"
        // single controller: the lib resolves the card (account's own card → next UNCLAIMED rotation card)
        env.removeValue(forKey: "CC_CARDS")
        p.environment = env

        let inPipe = Pipe(); let outPipe = Pipe()
        p.standardInput = inPipe
        p.standardOutput = outPipe
        p.standardError = outPipe
        sr.proc = p
        sr.stdin = inPipe.fileHandleForWriting
        sr.buffer = ""

        outPipe.fileHandleForReading.readabilityHandler = { [weak self] h in
            guard let self = self else { return }
            let d = h.availableData
            if d.isEmpty { return }
            sr.buffer += String(data: d, encoding: .utf8) ?? ""
            while let nl = sr.buffer.firstIndex(of: "\n") {
                let line = String(sr.buffer[..<nl]); sr.buffer = String(sr.buffer[sr.buffer.index(after: nl)...])
                let t = line.trimmingCharacters(in: .whitespaces)
                if t.isEmpty { continue }
                DispatchQueue.main.async {
                    if t.contains("@@NEED_LINK@@") {
                        if !self.zfKey.isEmpty {
                            sr.row.statusL.stringValue = "waiting for email…"
                            sr.row.statusL.textColor = C.warn
                            self.appendLog("NEED LINK → auto-fetching via zerofraud for \(sr.email)", tag: sr.idx)
                            self.zfWaitLink(sr)
                            return
                        }
                        sr.row.statusL.stringValue = "waiting for link"
                        sr.row.statusL.textColor = C.warn
                        sr.row.showLink = true
                        self.appendLog("NEED LINK → paste it for \(sr.email)", tag: sr.idx)
                        // popup box asking for the confirmation link
                        if let link = self.promptText("Confirmation link", message: "Paste the verification link sent to \(sr.email)", placeholder: "https://crowncoinscasino.com/auth/action?…") {
                            sr.stdin?.write((link + "\n").data(using: .utf8)!)
                            sr.row.showLink = false
                            sr.row.statusL.stringValue = "link sent"
                            sr.row.statusL.textColor = C.accent
                            self.appendLog("link sent for \(sr.email)", tag: sr.idx)
                        }
                        return
                    }
                    if t.contains("manual control detected") { self.manualControl = true; self.updateBanner() }
                    else if t.contains("manual control released") { self.manualControl = false; self.updateBanner() }
                    if t.contains("[proxy] BAD PROXY") { self.canvas.showToast("⚠  Proxy bad — configure new proxies") }
                    if t.contains("declined (retryable-failure)") || t.contains("declined (oops") { sr.cardDeclinedReal = true }
                    if let sc = self.parseScBalance(t) { self.canvas.setScBalance(sc) }
                    if let tp = self.parseTopup(t) {
                        sr.topupSC = tp
                        sr.row.statusL.stringValue = (sr.isDone ? "DONE" : "PAID ✓") + String(format: " · SC %.2f", tp)
                        sr.row.statusL.textColor = C.accent
                    }
                    if t.contains("[done]") {
                        sr.isDone = true
                        sr.row.statusL.stringValue = String(format: "DONE ✓ · SC %.2f", sr.topupSC)
                        sr.row.statusL.textColor = C.accent
                        self.untrackGoal(sr.email)
                        self.appendLog("session done — card declined — topped up \(String(format: "%.2f", sr.topupSC)) SC (window stays open)", tag: sr.idx)
                    }
                    if t.contains("[card] SUCCESS") {
                        sr.hasPurchased = true
                        sr.row.statusL.stringValue = "PAID ✓"; sr.row.statusL.textColor = C.accent
                        self.canvas.showToast("✓  Card payment successful")
                        self.removeAttemptedCard(tag: sr.idx)
                        self.scheduleRebuy(sr)
                    } else if t.contains("[card] card declined") || t.contains("[card] all cards failed") {
                        sr.row.statusL.stringValue = "card declined"; sr.row.statusL.textColor = C.warn
                    } else if t.contains("GOAL reached") {
                        sr.row.statusL.stringValue = "GOAL $99.99 ✓"; sr.row.statusL.textColor = C.accent; sr.row.showLink = false
                        self.canvas.showToast("✓  $99.99 goal reached")
                        if self.canvas.keepCheck.state == .on { self.registerGoal(sr) }
                    } else if t.contains("ERROR:") || t.contains("did not succeed") { sr.row.statusL.stringValue = "failed"; sr.row.statusL.textColor = C.danger }
                    else if t.contains("CREATE ACCOUNT") { sr.row.statusL.stringValue = "signing up"; sr.row.statusL.textColor = C.muted }
                    else if t.contains("verification") && t.lowercased().contains("success") {
                        sr.row.statusL.stringValue = "✓ email verified"; sr.row.statusL.textColor = C.accent
                        self.canvas.showToast("✓  Email verified")
                    }
                    else if t.contains("phone") && t.contains("got code") { sr.row.statusL.stringValue = "phone verified"; sr.row.statusL.textColor = C.muted }
                    else if t.contains("tutorial") && (t.contains("skipped") || t.contains("finished")) { sr.row.statusL.stringValue = "tutorial done"; sr.row.statusL.textColor = C.muted }
                    else if t.contains("manual address mode") { sr.row.statusL.stringValue = "address: fill it in"; sr.row.statusL.textColor = C.warn }
                    self.appendLog(t, tag: sr.idx)
                }
            }
        }
        p.terminationHandler = { [weak self] proc in
            DispatchQueue.main.async {
                guard let alive = self, alive.sessions.contains(where: { $0 === sr }) else { return }
                outPipe.fileHandleForReading.readabilityHandler = nil
                if proc.terminationStatus == 5 {
                    sr.row.statusL.stringValue = "payment stuck → restarting"
                    sr.row.statusL.textColor = C.warn
                    self?.appendLog("session #\(sr.idx) exited (5 = connection/payment failed) — switching to another proxy", tag: sr.idx)
                    self?.restartAndResume(sr, switchProxy: true)
                    return
                }
                if proc.terminationStatus == 4 {
                    sr.row.statusL.stringValue = sr.hasPurchased ? "rebuy declined — window stays open" : "declined → restarting"
                    sr.row.statusL.textColor = sr.hasPurchased ? C.accent : C.warn
                    self?.appendLog("session #\(sr.idx) exited (4 = card declined)", tag: sr.idx)
                    if sr.hasPurchased {
                        self?.respawnAfterDecline(sr)
                        return
                    }
                    if sr.counted { self?.activeCount = max(0, (self?.activeCount ?? 1) - 1); sr.counted = false }
                    self?.updateBanner()
                    self?.respawnAfterDecline(sr)
                    return
                }
                if proc.terminationStatus != 0 && sr.row.statusL.stringValue != "GOAL $99.99 ✓" && sr.row.statusL.stringValue != "PAID ✓" {
                    sr.row.statusL.stringValue = proc.terminationStatus == 3 ? "paused → resuming" : "exited \(proc.terminationStatus)"
                    sr.row.statusL.textColor = proc.terminationStatus == 3 ? C.warn : C.danger
                }
                self?.appendLog("session #\(sr.idx) exited (\(proc.terminationStatus))")
                if proc.terminationStatus == 3 {
                    self?.resumeOne(sr, wasAuto: true)   // keeps activeCount until the resume finishes
                } else {
                    self?.sessionFinished(sr, proc.terminationStatus)
                }
            }
        }
        try? p.run()
    }

    @objc func sendLink(_ sender: NSButton) {
        let i = sender.tag
        guard let sr = sessions.first(where: { $0.idx == i }) else { return }
        let link = sr.row.linkField.stringValue.trimmingCharacters(in: .whitespaces)
        guard !link.isEmpty else { return }
        sr.stdin?.write((link + "\n").data(using: .utf8)!)
        sr.row.showLink = false
        sr.row.statusL.stringValue = "link sent"
        sr.row.statusL.textColor = C.accent
        appendLog("link sent for \(sr.email)", tag: sr.idx)
    }

    @objc func stopAll() {
        stoppedByUser = true
        manualControl = false
        activeCount = 0
        cooldownTimer?.invalidate(); cooldownUntil = 0
        for sr in sessions { sr.rebuyTimer?.invalidate(); sr.rebuyTimer = nil; sr.rebuyAt = nil }
        let procs = sessions.compactMap { $0.proc }
        sessions.removeAll()          // detach handlers so stale termination callbacks can't respawn / touch UI
        pendingEmails.removeAll()
        canvas.clearRows()
        updateBanner()
        goalWindows.removeAll()
        for p in procs where p.isRunning { p.terminate() }   // terminate() on an already-exited Process can crash
        // also close every Vision browser window connected to the sessions
        let sp = Process()
        sp.executableURL = URL(fileURLWithPath: "/usr/bin/env")
        sp.arguments = ["node", "tools/stop-all.mjs"]   // full stop: worker killed + queue cleared + children killed + profiles stopped
        sp.currentDirectoryURL = root
        let out = Pipe(); sp.standardOutput = out; sp.standardError = out
        out.fileHandleForReading.readabilityHandler = { [weak self] h in
            let d = h.availableData
            guard !d.isEmpty, let t = String(data: d, encoding: .utf8) else { return }
            DispatchQueue.main.async { for line in t.split(separator: "\n") { self?.appendLog(String(line)) }; self?.refreshActiveAccounts() }
        }
        sp.terminationHandler = { _ in out.fileHandleForReading.readabilityHandler = nil }
        try? sp.run()
        appendLog("stopped all sessions")
    }

    func resumeOne(_ sr: SessionRun, wasAuto: Bool = false, nextCard: Bool = false, rebuy: Bool = false) {
        checkBalances(tag: sr.idx)
        let email = sr.email
        let st = root.appendingPathComponent("state/\(email.replacingOccurrences(of: "/", with: "_")).json")
        if !FileManager.default.fileExists(atPath: st.path) {
            appendLog("no state file for \(email)", tag: sr.idx)
            if wasAuto { sessionFinished(sr, 1) }
            return
        }
        appendLog("resuming \(email) …", tag: sr.idx)
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/usr/bin/env")
        p.arguments = ["node", "resume.mjs", "--email", email]
        p.currentDirectoryURL = root
        var env = ProcessInfo.processInfo.environment
        env["CC_NEW_NUMBER"] = "1"
        env["CC_MANUAL_ADDRESS"] = "0"
        env["CC_CARD_BILLING"] = canvas.addrCheck.state == .on ? "1" : "0"
        if rebuy { env["CC_REBUY"] = "1" } else { env.removeValue(forKey: "CC_REBUY") }
        // single controller: the lib resolves the card (account's own card → next UNCLAIMED rotation card)
        env.removeValue(forKey: "CC_CARDS")
        p.environment = env
        let out = Pipe(); p.standardOutput = out; p.standardError = out
        var buf = ""
        sr.proc = p
        sr.stdin = nil
        out.fileHandleForReading.readabilityHandler = { [weak self] h in
            let d = h.availableData; if d.isEmpty { return }
            buf += String(data: d, encoding: .utf8) ?? ""
            while let nl = buf.firstIndex(of: "\n") {
                let line = String(buf[..<nl]); buf = String(buf[buf.index(after: nl)...])
                let t = line.trimmingCharacters(in: .whitespaces)
                if t.isEmpty { continue }
                DispatchQueue.main.async {
                    if t.contains("manual control detected") { self?.manualControl = true; self?.updateBanner() }
                    else if t.contains("manual control released") { self?.manualControl = false; self?.updateBanner() }
                    if t.contains("[proxy] BAD PROXY") { self?.canvas.showToast("⚠  Proxy bad — configure new proxies") }
                    if t.contains("declined (retryable-failure)") || t.contains("declined (oops") { sr.cardDeclinedReal = true }
                    if let sc = self?.parseScBalance(t) { self?.canvas.setScBalance(sc) }
                    if let tp = self?.parseTopup(t) {
                        sr.topupSC = tp
                        sr.row.statusL.stringValue = (sr.isDone ? "DONE" : "PAID ✓") + String(format: " · SC %.2f", tp)
                        sr.row.statusL.textColor = C.accent
                    }
                    if t.contains("[done]") {
                        sr.isDone = true
                        sr.row.statusL.stringValue = String(format: "DONE ✓ · SC %.2f", sr.topupSC)
                        sr.row.statusL.textColor = C.accent
                        self?.untrackGoal(sr.email)
                        self?.appendLog("session done — card declined — topped up \(String(format: "%.2f", sr.topupSC)) SC (window stays open)", tag: sr.idx)
                    }
                    if t.contains("[card] SUCCESS") {
                        sr.hasPurchased = true
                        sr.row.statusL.stringValue = "PAID ✓"; sr.row.statusL.textColor = C.accent
                        self?.canvas.showToast("✓  Card payment successful")
                        self?.removeAttemptedCard(tag: sr.idx)
                        self?.scheduleRebuy(sr)
                    }
                    else if t.contains("GOAL reached") {
                        sr.row.statusL.stringValue = "GOAL $99.99 ✓"; sr.row.statusL.textColor = C.accent
                        self?.canvas.showToast("✓  $99.99 goal reached")
                        if self?.canvas.keepCheck.state == .on { self?.registerGoal(sr) }
                    }
                    else if t.contains("paused") { sr.row.statusL.stringValue = "paused again"; sr.row.statusL.textColor = C.warn }
                    self?.appendLog(t, tag: sr.idx)
                }
            }
        }
        p.terminationHandler = { [weak self] proc in
            out.fileHandleForReading.readabilityHandler = nil
            DispatchQueue.main.async {
                guard let alive = self, alive.sessions.contains(where: { $0 === sr }) else { return }
                if proc.terminationStatus == 5 {
                    self?.appendLog("session #\(sr.idx) exited (5 = connection/payment failed) — switching to another proxy", tag: sr.idx)
                    self?.restartAndResume(sr, switchProxy: true)
                    return
                }
                if proc.terminationStatus == 4 {
                    self?.appendLog("session #\(sr.idx) exited (4 = card declined)", tag: sr.idx)
                    if !sr.hasPurchased {
                        if sr.counted { self?.activeCount = max(0, (self?.activeCount ?? 1) - 1); sr.counted = false }
                        self?.updateBanner()
                    }
                    self?.respawnAfterDecline(sr)
                    return
                }
                self?.sessionFinished(sr, proc.terminationStatus)
            }
        }
        try? p.run()
    }

    @objc func resumePaused() {
        var any = false
        for sr in sessions { resumeOne(sr); any = true }
        if !any {
            var emails = parseEmails()
            if emails.isEmpty {
                // Emails box is hidden now — resume the most recently saved session only
                let dir = root.appendingPathComponent("state")
                var newest: (String, Date)? = nil
                if let files = try? FileManager.default.contentsOfDirectory(atPath: dir.path) {
                    for f in files where f.hasSuffix(".json") {
                        let p = dir.appendingPathComponent(f)
                        if let d = (try? FileManager.default.attributesOfItem(atPath: p.path))?[.modificationDate] as? Date,
                           newest == nil || d > newest!.1 { newest = (String(f.dropLast(5)), d) }
                    }
                }
                if let n = newest { emails = [n.0] }
            }
            guard !emails.isEmpty else { appendLog("nothing to resume (no saved state)"); return }
            for (i, email) in emails.enumerated() {
                let sr = SessionRun(email: email, idx: i)
                let row = SessionRow(email: email, idx: i, target: self, action: #selector(sendLink(_:)))
                sr.row = row
                sessions.append(sr)
                canvas.addRow(row)
                resumeOne(sr)
            }
        }
    }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.run()

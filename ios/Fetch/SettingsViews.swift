// SPDX-License-Identifier: AGPL-3.0-only
import AuthenticationServices
import SwiftUI
import UIKit
import UniformTypeIdentifiers
import UserNotifications

struct SettingsView: View {
    @Environment(AppStore.self) private var store
    @AppStorage("wifiOnly") private var wifiOnly = false
    var body: some View {
        @Bindable var store=store
        Form {
            if let api = store.api, store.connected {
                XCenterAccountSection(api: api).id(api.profile.id)
            }
            if AppStore.managedServer != nil {
                Section("Fetch") {
                    if !store.connected {
                        NavigationLink { ServerSetupView() } label: { Label("Sign in", systemImage: "person.crop.circle") }
                    }
                }
            } else {
            Section("Your servers") {
                ForEach(store.profiles) { profile in
                    Button {
                        store.selectedId=profile.id; store.jobs=AppStore.load("jobs-\(profile.id).json",default:[])
                        UserDefaults.standard.set(profile.id,forKey:"server"); Task { await store.refresh() }
                    } label: { HStack { Label(profile.name,systemImage:"server.rack"); Spacer(); if profile.id==store.selectedId { Image(systemName:"checkmark") } } }
                }
                NavigationLink { ServerSetupView() } label: { Label("Connect a server",systemImage:"plus.circle") }
                NavigationLink { DiagnosticsView() } label: { Label("Connection diagnostics",systemImage:"waveform.path.ecg") }
            }
            }
            Section("Transfers") {
                Toggle("Transfer on Wi-Fi only",isOn:$wifiOnly)
                Text("Applies to newly started transfers. iOS schedules background networking.").font(.caption).foregroundStyle(.secondary)
                Button("Enable completion notifications") { Task { _ = try? await UNUserNotificationCenter.current().requestAuthorization(options:[.alert,.sound]) } }
            }
            Section("Privacy & security") {
                DisclosureGroup("What leaves your device?") { Text("Submitted URLs go to your configured server. The source website sees requests from that server. No advertising, tracking or analytics are included. Credentials are kept in Keychain. Server copies expire according to server retention settings; exporting a file does not delete them.") }
                if let api=store.api {
                    Button("Revoke this session",role:.destructive) {
                        Task {
                            do {
                                let _:EmptyResponse=try await api.request("auth/logout",method:"POST")
                                Keychain.remove(api.profile.id); store.connected=false
                            } catch { store.error=error.localizedDescription }
                        }
                    }
                }
            }
            Section("About") {
                NavigationLink { ChangelogView() } label: { Label("What’s New",systemImage:"sparkles") }
                NavigationLink { UpdatesView() } label: { Label("Updates",systemImage:"arrow.triangle.2.circlepath") }
                LabeledContent("License",value:"AGPL-3.0-only")
                if AppStore.managedServer == nil {
                    Button("Version \(AppStore.version)") { store.versionTapped() }
                    Text("Build \(AppStore.commit)").font(.caption.monospaced()).textSelection(.enabled)
                } else {
                    LabeledContent("Version", value: AppStore.version)
                }
            }
            if store.developer {
                Section("Developer options") {
                    NavigationLink { DiagnosticsView() } label: { Label("Diagnostics",systemImage:"stethoscope") }
                    NavigationLink { DeveloperAccess { IdeasView() } } label: { Label("Ideas",systemImage:"lightbulb") }
                    NavigationLink { DeveloperAccess { ServerAdminView() } } label: { Label("Server management",systemImage:"slider.horizontal.3") }
                    Text("Access closes after 30 seconds without interaction or when switching tabs.").font(.caption)
                }
            }
        }.navigationTitle("Settings")
    }
}
struct ServerSetupView: View {
    var pairingLink: String? = nil
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var name="My server"
    @State private var address=""
    @State private var password=""
    @State private var challenge=""
    @State private var pairing=false
    @State private var scanning=false
    @State private var busy=false
    @State private var managedMode: Bool?
    @State private var signInTask: Task<Void, Never>?
    @State private var signInBrowser: ASWebAuthenticationSession?
    @State private var signInAnchor: XCenterBrowserAnchor?
    var body: some View {
        Form {
            if managedMode == true {
                Section("Fetch") {
                    Button("Sign in with X-Center ID", systemImage: "person.crop.circle") { startManagedSignIn() }
                        .disabled(signInTask != nil)
                    if signInTask != nil {
                        ProgressView("Waiting for sign-in…")
                        Button("Cancel sign-in") { signInTask?.cancel() }
                    }
                }
            } else if AppStore.managedServer != nil && managedMode == nil {
                Section {
                    ProgressView("Checking sign-in…")
                    Button("Retry") { Task { await checkMode() } }
                }
            } else {
            Section(AppStore.managedServer == nil ? "Self-hosted server" : "Fetch") {
                if AppStore.managedServer == nil {
                TextField("Name",text:$name)
                TextField("https://fetch.example.com",text:$address).keyboardType(.URL).textInputAutocapitalization(.never).autocorrectionDisabled()
                }
                Button { scanning=true } label: { Label("Scan pairing QR code",systemImage:"qrcode.viewfinder") }
                Toggle("Use a pairing challenge",isOn:$pairing)
                if pairing { TextField("One-use challenge from administrator",text:$challenge).textInputAutocapitalization(.never).autocorrectionDisabled() }
                else { SecureField("Administrator password",text:$password) }
            }
            Section {
                Button(AppStore.managedServer == nil ? "Connect securely" : "Sign in", systemImage: "person.crop.circle") {
                    busy=true
                    Task {
                        defer { busy=false }
                        do {
                            let url = try AppStore.managedServer ?? FetchAPI.validatedURL(address.trimmingCharacters(in: .whitespacesAndNewlines))
                            let profile = AppStore.managedServer.flatMap { endpoint in
                                store.profiles.first { $0.url == endpoint }
                            } ?? ServerProfile(name: AppStore.managedServer == nil ? (name.isEmpty ? "Fetch server" : name) : "Fetch", url: url)
                            let api=FetchAPI(profile:profile,token:"")
                            let session:SessionToken = try await api.send(pairing ? "pairing/complete" : "auth/login",object:pairing ? ["challenge":challenge,"device_name":UIDevice.current.name] : ["username":"admin","password":password,"device_name":UIDevice.current.name])
                            try Keychain.save(session.token,for:profile.id)
                            if !store.profiles.contains(where: { $0.id == profile.id }) { store.profiles.append(profile) }
                            store.selectedId = profile.id
                            try AppStore.save(store.profiles,name:"servers.json"); UserDefaults.standard.set(profile.id,forKey:"server")
                            password=""; challenge=""; store.pairingURL=nil; await store.refresh(); dismiss()
                        } catch { store.error=error.localizedDescription }
                    }
                }.disabled(busy || (AppStore.managedServer == nil && address.isEmpty))
                if busy { ProgressView("Connecting…") }
                Text("Use a trusted HTTPS endpoint. Pairing challenges expire after three minutes and grant access to the personal media library without server administration.").font(.footnote).foregroundStyle(.secondary)
            }
            }
        }.navigationTitle(AppStore.managedServer == nil ? "Connect a server" : "Sign in")
            .task { await checkMode() }
            .onDisappear { signInTask?.cancel() }
            .onAppear { if let pairingLink { receivePairing(pairingLink) } }
            .sheet(isPresented:$scanning) { PairingScanner { value in scanning=false; receivePairing(value) } }
    }
    private func checkMode() async {
        guard AppStore.managedServer != nil, let api = store.api else { return }
        do {
            let mode: XCenterSignInMode = try await api.request("account/xcenter/sign-in-mode")
            managedMode = mode.xcenterOnly
        } catch { store.error = error.localizedDescription }
    }

    private func startManagedSignIn() {
        guard let api = store.api else { return }
        signInTask = Task {
            defer {
                let session = signInBrowser
                signInBrowser = nil
                signInAnchor = nil
                session?.cancel()
                signInTask = nil
            }
            do {
                let link: XCenterSignInStart = try await api.request("account/xcenter/signin", method: "POST")
                guard link.url.scheme == "https", link.url.host == api.profile.url.host,
                      link.url.port == api.profile.url.port, link.url.user == nil, link.url.password == nil,
                      link.url.path.hasPrefix("/api/v1/account/xcenter/open/"),
                      let window = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene })
                        .filter({ $0.activationState == .foregroundActive }).compactMap(\.keyWindow).first else {
                    throw APIError.message("The account sign-in browser is unavailable.")
                }
                try Task.checkCancellation()
                let anchor = XCenterBrowserAnchor(window: window)
                let browser = ASWebAuthenticationSession(url: link.url, callbackURLScheme: nil) { _, _ in
                    Task { @MainActor in
                        if signInBrowser != nil { signInTask?.cancel() }
                    }
                }
                signInAnchor = anchor
                signInBrowser = browser
                browser.presentationContextProvider = anchor
                guard browser.start() else { throw APIError.message("Could not open X-Center ID.") }
                let deadline = Date().addingTimeInterval(600)
                while Date() < deadline {
                    try await Task.sleep(for: .seconds(2))
                    let result: XCenterSignInResult = try await api.send(
                        "account/xcenter/signin/" + link.id, object: ["proof": link.proof]
                    )
                    try Task.checkCancellation()
                    if result.state == "denied" {
                        throw APIError.message("This private Fetch server is linked to a different X-Center ID. Sign in with the account registered for Fetch.")
                    }
                    if result.state == "failed" { break }
                    if result.state == "ready", let token = result.token {
                        try Keychain.save(token, for: api.profile.id)
                        await store.refresh()
                        dismiss()
                        return
                    }
                }
                throw APIError.message("Sign-in ended. Try again.")
            } catch is CancellationError {
            } catch { store.error = error.localizedDescription }
        }
    }

    private func receivePairing(_ value:String) {
        guard let components=URLComponents(string:value), components.scheme=="fetch", components.host=="pair",
              let server=components.queryItems?.first(where:{$0.name=="server"})?.value,
              let code=components.queryItems?.first(where:{$0.name=="challenge"})?.value,
              (try? FetchAPI.validatedURL(server)) != nil else { store.error="This is not a valid Fetch pairing code."; return }
        if let endpoint = AppStore.managedServer, (try? FetchAPI.validatedURL(server)) != endpoint {
            store.error = "This pairing code belongs to a different server."
            return
        }
        address=server; challenge=code; pairing=true
    }
}
private struct XCenterSignInMode: Decodable { let xcenterOnly: Bool }
private struct XCenterSignInStart: Decodable { let id: String; let proof: String; let url: URL }
private struct XCenterSignInResult: Decodable { let state: String; let token: String? }
struct DiagnosticsView: View {
    @Environment(AppStore.self) private var store
    @State private var text="Checking…"
    var body: some View {
        ScrollView { Text(text).font(.footnote.monospaced()).textSelection(.enabled).frame(maxWidth:.infinity,alignment:.leading).padding() }
            .navigationTitle("Diagnostics")
            .toolbar { ShareLink(item:text) { Label("Export",systemImage:"square.and.arrow.up") } }
            .task {
                guard let api=store.api else { text="No server configured."; return }
                do {
                    struct Value:Decodable { let server:String; let python:String; let ytDlp:String; let ffmpeg:String; let ffprobe:String; let commit:String }
                    let versions:Value=try await api.request("versions")
                    text="Fetch \(AppStore.version)\nClient commit: \(AppStore.commit)\nAPI: 1\nServer: \(versions.server)\nServer commit: \(versions.commit)\nPython: \(versions.python)\nyt-dlp: \(versions.ytDlp)\n\(versions.ffmpeg)\n\(versions.ffprobe)\nCached jobs: \(store.jobs.count)\nCredentials and source URLs are omitted."
                } catch { text=error.localizedDescription }
            }
    }
}
struct ServerAdminView: View {
    @Environment(AppStore.self) private var store
    @State private var concurrency=2
    @State private var retention=168
    @State private var challenge=""
    var body: some View {
        Form {
            Section("Worker limits") {
                Stepper("Concurrent jobs: \(concurrency)",value:$concurrency,in:1...4)
                Stepper("Retention: \(retention) hours",value:$retention,in:1...8760)
                Button("Save server settings") {
                    Task {
                        guard let api=store.api else { return }
                        do { let _:ServerSettings=try await api.send("admin/settings",method:"PATCH",object:["concurrency":concurrency,"retention_hours":retention]) }
                        catch { store.error=error.localizedDescription }
                    }
                }
            }
            Section("Pair another device") {
                Button("Create one-use pairing challenge") {
                    Task {
                        guard let api=store.api else { return }
                        do { let result:Challenge=try await api.request("pairing/start",method:"POST"); challenge=result.challenge }
                        catch { store.error=error.localizedDescription }
                    }
                }
                if !challenge.isEmpty { Text(challenge).textSelection(.enabled); Text("Expires in three minutes. Share only with a trusted device.").font(.caption) }
            }
        }.navigationTitle("Server management").task {
            if let api=store.api,let settings:ServerSettings=try? await api.request("admin/settings") { concurrency=settings.concurrency; retention=settings.retentionHours }
        }
    }
    struct ServerSettings:Codable { let concurrency:Int; let retentionHours:Int }
    struct Challenge:Decodable { let challenge:String }
}
struct IdeasView:View {
    @Environment(AppStore.self) private var store
    @State private var search=""
    @State private var editing:DeveloperIdea?
    @State private var importing=false
    @State private var incoming:IdeasArchive?
    @State private var exporting=false
    @State private var document=JSONDocument()
    var body:some View {
        List {
            ForEach(store.ideas.filter { search.isEmpty || $0.title.localizedCaseInsensitiveContains(search) }.sorted { $0.modified > $1.modified }) { idea in
                Button { editing=idea } label: {
                    VStack(alignment:.leading) { Label(idea.title,systemImage:idea.category == "Bug Fix" ? "ladybug" : "lightbulb"); Text(idea.status.rawValue).font(.caption).foregroundStyle(.secondary) }
                }.swipeActions { Button("Delete",role:.destructive) { store.ideas.removeAll { $0.id==idea.id }; store.recordIdeas() }; Button("Duplicate") { var copy=idea; copy.id=UUID().uuidString; copy.title += " (copy)"; store.ideas.append(copy); store.recordIdeas() } }
            }
            if store.ideas.isEmpty { ContentUnavailableView("Keep your next idea",systemImage:"lightbulb",description:Text("Ideas are saved on this device, even offline.")) }
        }.navigationTitle("Ideas").searchable(text:$search)
            .toolbar {
                ToolbarItem(placement:.primaryAction) { Button { editing=DeveloperIdea() } label: { Label("New idea",systemImage:"plus") } }
                ToolbarItem(placement:.secondaryAction) { Button("Import JSON") { importing=true } }
                ToolbarItem(placement:.secondaryAction) { Button("Export JSON") { document=JSONDocument(data:(try? JSONEncoder().encode(IdeasArchive(ideas:store.ideas))) ?? Data()); exporting=true } }
            }
            .sheet(item:$editing) { idea in IdeaEditor(idea:idea) }
            .fileImporter(isPresented:$importing,allowedContentTypes:[.json]) { result in
                do {
                    let url=try result.get(); let access=url.startAccessingSecurityScopedResource(); defer { if access { url.stopAccessingSecurityScopedResource() } }
                    let data=try Data(contentsOf:url); guard data.count <= 10_000_000 else { throw CocoaError(.fileReadTooLarge) }
                    incoming=try JSONDecoder().decode(IdeasArchive.self,from:data).validated()
                } catch { store.error=error.localizedDescription }
            }
            .confirmationDialog("Review import: \(incoming?.ideas.count ?? 0) ideas. Existing entries are preserved; conflicts become separate copies.",isPresented:Binding(get:{incoming != nil},set:{if !$0 {incoming=nil}}),titleVisibility:.visible) {
                Button("Merge ideas") { if let incoming { store.ideas=incoming.merging(into:store.ideas); store.recordIdeas() }; incoming=nil }
            }
            .fileExporter(isPresented:$exporting,document:document,contentType:.json,defaultFilename:"Fetch-Ideas") { result in if case .failure(let error)=result { store.error=error.localizedDescription } }
    }
}
struct IdeaEditor:View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State var idea:DeveloperIdea
    var body:some View {
        NavigationStack {
            Form {
                TextField("Title",text:$idea.title)
                TextEditor(text:$idea.description).frame(minHeight:160).accessibilityLabel("Idea description and reproduction steps")
                Picker("Category",selection:$idea.category) { ForEach(["Feature","Improvement","Bug Fix","UI/UX","Performance","Other"],id:\.self) { Text($0) } }
                Picker("Priority",selection:$idea.priority) { ForEach(["Low","Normal","High","Critical"],id:\.self) { Text($0) } }
                Picker("Status",selection:$idea.status) { ForEach(IdeaStatus.allCases,id:\.self) { Text($0.rawValue).tag($0) } }
                DisclosureGroup("Implementation history") { ForEach(idea.history,id:\.self) { Text($0).font(.caption) }; ForEach(idea.implementationReferences,id:\.self) { Text($0).font(.caption) } }
            }.navigationTitle("Idea").onChange(of:idea) { _,_ in store.lastInteraction=Date() }.toolbar {
                ToolbarItem(placement:.cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement:.confirmationAction) { Button("Save") {
                    idea.modified=Date().timeIntervalSince1970; idea.history.append("\(Date().formatted(.iso8601)): \(idea.status.rawValue)")
                    if let index=store.ideas.firstIndex(where:{$0.id==idea.id}) { store.ideas[index]=idea } else { store.ideas.append(idea) }
                    store.recordIdeas(); dismiss()
                }.disabled(idea.title.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty) }
            }
        }
    }
}
struct JSONDocument:FileDocument {
    static var readableContentTypes:[UTType] { [.json] }
    var data=Data()
    init(data:Data=Data()) { self.data=data }
    init(configuration:ReadConfiguration) throws { data=configuration.file.regularFileContents ?? Data() }
    func fileWrapper(configuration:WriteConfiguration) throws -> FileWrapper { FileWrapper(regularFileWithContents:data) }
}
struct ChangelogView:View {
    var body:some View {
        List {
            if let release=ReleaseCatalog.current {
                Section("\(release.version) · \(release.date) · \(release.status.capitalized)") {
                    ForEach(release.highlights,id:\.text) { Label($0.text,systemImage:$0.icon) }
                    DisclosureGroup("Fixes & Improvements") { ForEach(release.fixes,id:\.self) { Text($0) } }
                }
            } else { ContentUnavailableView("Release details unavailable",systemImage:"doc.text") }
            Section("Build information") { LabeledContent("Version",value:AppStore.version);Text(AppStore.commit).font(.caption.monospaced()).textSelection(.enabled) }
        }.navigationTitle("What’s New")
    }
}
struct UpdatesView:View {
    @Environment(AppStore.self) private var store
    @AppStorage("automaticUpdates") private var automatic=true
    var body:some View {
        Form {
            Section {
                LabeledContent("Installed",value:AppStore.version)
                LabeledContent("Channel",value:UpdateStore.channel.capitalized)
                Toggle("Check automatically",isOn:$automatic)
                if let date=store.updates.lastSuccessfulCheck { LabeledContent("Last successful check",value:date.formatted()) }
                Text(store.updates.message).font(.subheadline)
                if !store.connected { Label("Cached information · server disconnected",systemImage:"wifi.slash").font(.caption) }
                Button("Check for Updates") { Task { if let api=store.api { await store.updates.check(using:api,force:true) } } }.disabled(store.updates.checking || store.api == nil)
                if store.updates.checking { ProgressView("Checking…") }
            }
            if let candidate=store.updates.result?.candidate {
                Section("Version \(candidate.version) · Build \(candidate.build)") {
                    ForEach(candidate.highlights ?? [],id:\.text) { Label($0.text,systemImage:$0.icon) }
                    DisclosureGroup("Fixes & Improvements") { ForEach(candidate.fixes ?? [],id:\.self) { Text($0) } }
                    if let url=URL(string:candidate.releaseUrl),url.scheme=="https",url.host=="github.com" { Link("View release and signing instructions",destination:url) }
                    Text("Native updates follow your signing or store channel. An unsigned IPA requires an external signing/install workflow.").font(.footnote)
                }
            }
            NavigationLink { ChangelogView() } label: { Label("Full changelog",systemImage:"clock.arrow.circlepath") }
        }.navigationTitle("Updates")
    }
}
struct DeveloperAccess<Content: View>: View {
    @Environment(AppStore.self) private var store
    let content: () -> Content
    init(@ViewBuilder content: @escaping () -> Content) { self.content=content }
    var body: some View {
        if store.developer { content() }
        else { ContentUnavailableView("Developer access expired", systemImage: "lock", description: Text("Return to Settings and tap the version three times to reopen developer options.")) }
    }
}

struct XCenterAccount: Decodable {
    let linked: Bool
    var name: String?
    var username: String?
    var givenName: String?
    var familyName: String?
    var hasPicture: Bool?
    var settings: Bool?
    var history: Bool?
    var canSync: Bool?
    var canSaveFiles: Bool?
    var reconnect: Bool?
    var staysSignedIn: Bool?
}

private struct XCenterAvatar: Decodable { let content: String }
private struct XCenterAvailability: Decodable { let available: Bool }
private struct XCenterLink: Decodable { let id: String; let url: URL }
private struct XCenterLinkStatus: Decodable { let state: String; let name: String? }
private struct XCenterPreferences: Codable {
    let automaticUpdates: Bool
    let wifiOnly: Bool
    let defaultPreset: String
}
private struct XCenterPreferenceRecord: Decodable {
    let revision: Int
    let preferences: XCenterPreferences?
}
private struct XCenterHistoryRecord: Decodable, Identifiable {
    let id: String
    let title: String
    let created: TimeInterval
}
private struct XCenterHistoryPage: Decodable {
    let records: [XCenterHistoryRecord]
    let cursor: String?
    let moreToSync: Bool
}

@MainActor
private final class XCenterBrowserAnchor: NSObject, ASWebAuthenticationPresentationContextProviding {
    let window: UIWindow

    init(window: UIWindow) { self.window = window }

    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor { window }
}

@MainActor
private struct XCenterAccountSection: View {
    let api: FetchAPI
    @AppStorage("automaticUpdates") private var automaticUpdates = true
    @AppStorage("wifiOnly") private var wifiOnly = false
    @AppStorage("defaultPreset") private var defaultPreset = "compatible"
    @State private var available = false
    @State private var managedLogin = false
    @State private var showingSync = false
    @State private var avatar: UIImage?
    @State private var account = XCenterAccount(linked: false)
    @State private var browser: ASWebAuthenticationSession?
    @State private var browserAnchor: XCenterBrowserAnchor?
    @State private var linking: Task<Void, Never>?
    @State private var attempt: XCenterLink?
    @State private var proposedName: String?
    @State private var showingConfirmation = false
    @State private var working = false
    @State private var message: String?
    @State private var records: [XCenterHistoryRecord] = []
    @State private var cursor: String?

    private let accountPath = "account/xcenter"

    var body: some View {
        if available {
            Section("X-Center ID") {
                if account.linked {
                    Button {
                        showingSync.toggle()
                    } label: {
                        HStack(spacing: 12) {
                            if let avatar {
                                Image(uiImage: avatar).resizable().scaledToFill()
                                    .frame(width: 48, height: 48).clipShape(Circle()).accessibilityHidden(true)
                            } else {
                                Image(systemName: "person.crop.circle").font(.system(size: 42)).accessibilityHidden(true)
                            }
                            VStack(alignment: .leading) {
                                Text(account.name ?? "X-Center ID").font(.headline)
                                if let username = account.username {
                                    Text("@" + username).font(.subheadline).foregroundStyle(.secondary)
                                }
                            }
                            Spacer()
                            Image(systemName: showingSync ? "chevron.down" : "chevron.forward").accessibilityHidden(true)
                        }
                    }.accessibilityHint("Opens Fetch sync settings")
                    if account.staysSignedIn != true {
                        Text("This session only").font(.caption).foregroundStyle(.secondary)
                    }
                }
                if !account.linked || account.reconnect == true || account.canSync != true {
                    Button {
                        begin(files: account.canSaveFiles == true)
                    } label: {
                        Label(account.linked ? "Reconnect X-Center ID" : "Connect X-Center ID", systemImage: "person.crop.circle.badge.plus")
                    }.disabled(working || linking != nil)
                }
                if account.linked, account.canSaveFiles != true, account.reconnect != true {
                    Button { begin(files: true) } label: {
                        Label("Enable saving to Files", systemImage: "icloud.and.arrow.up")
                    }.disabled(working || linking != nil)
                }
                if linking != nil {
                    ProgressView("Waiting for sign-in…")
                    Button("Cancel connection") { stopLinking() }
                }
                if let message { Text(message).foregroundStyle(.secondary) }
                Link(destination: URL(string: "https://id.xcenter.it/")!) {
                    Label("Manage X-Center ID", systemImage: "arrow.up.right")
                }
                if account.linked && !managedLogin {
                    Button("Disconnect from Fetch", role: .destructive) {
                        perform {
                            let _: EmptyResponse = try await api.request(accountPath, method: "DELETE")
                            records = []
                            cursor = nil
                            try await reloadAccount()
                        }
                    }.disabled(working || linking != nil)
                }
            }
            if showingSync, account.canSync == true, account.reconnect != true {
                Section("Account sync") {
                    Toggle("Sync settings", isOn: Binding(
                        get: { account.settings == true },
                        set: { setChoices(settings: $0, history: account.history == true) }
                    ))
                    Toggle("Sync download history", isOn: Binding(
                        get: { account.history == true },
                        set: { setChoices(settings: account.settings == true, history: $0) }
                    ))
                    if account.settings == true {
                        Picker("Default download format", selection: $defaultPreset) {
                            Text("Compatible video").tag("compatible")
                            Text("Best available").tag("best")
                            Text("Audio").tag("audio")
                        }
                        Button("Use account settings") { perform { try await loadPreferences() } }
                        Button("Save settings to account") { perform { try await writePreferences() } }
                    }
                    if account.history == true {
                        Button("Sync history") { perform { try await syncHistory() } }
                        if !records.isEmpty {
                            DisclosureGroup("Account history") {
                                ForEach(records) { record in
                                    LabeledContent(record.title, value: Date(timeIntervalSince1970: record.created).formatted(date: .abbreviated, time: .omitted))
                                }
                                if let cursor {
                                    Button("Load more") { perform { try await syncHistory(cursor: cursor) } }
                                }
                            }
                        }
                    }
                }.disabled(working)
            }
        }
        Color.clear.frame(height: 0).listRowInsets(EdgeInsets()).accessibilityHidden(true)
            .task {
                guard !api.token.isEmpty,
                      let status: XCenterAvailability = try? await api.request(accountPath + "/available"),
                      status.available else { return }
                available = true
                if let mode: XCenterSignInMode = try? await api.request(accountPath + "/sign-in-mode") {
                    managedLogin = mode.xcenterOnly
                }
                try? await reloadAccount()
                if account.settings == true { try? await loadPreferences() }
                if account.history == true { try? await syncHistory() }
            }
            .onDisappear { stopLinking() }
            .confirmationDialog(
                "Connect as \(proposedName ?? "X-Center ID")?",
                isPresented: $showingConfirmation, titleVisibility: .visible
            ) {
                Button("Confirm connection") { approveLink() }
                Button("Cancel", role: .cancel) { stopLinking() }
            }
    }

    private func reloadAccount() async throws {
        account = try await api.request(accountPath)
        avatar = nil
        if account.hasPicture == true,
           let photo: XCenterAvatar = try? await api.request(accountPath + "/photo"),
           let bytes = Data(base64Encoded: photo.content) {
            avatar = UIImage(data: bytes)
        }
    }

    private func perform(_ operation: @escaping @MainActor () async throws -> Void) {
        working = true
        message = nil
        Task {
            defer { working = false }
            do { try await operation() }
            catch { message = error.localizedDescription }
        }
    }

    private func begin(files: Bool) {
        message = nil
        linking = Task {
            defer {
                let session = browser
                browser = nil
                browserAnchor = nil
                session?.cancel()
                linking = nil
            }
            do {
                let link: XCenterLink = try await api.send(accountPath + "/link", object: ["files": files])
                try Task.checkCancellation()
                guard link.url.scheme == "https", link.url.host == api.profile.url.host,
                      link.url.port == api.profile.url.port, link.url.path.hasPrefix("/api/v1/account/xcenter/open/"),
                      link.url.user == nil, link.url.password == nil,
                      let window = UIApplication.shared.connectedScenes
                        .compactMap({ $0 as? UIWindowScene })
                        .filter({ $0.activationState == .foregroundActive })
                        .compactMap(\.keyWindow).first else {
                    throw APIError.message("The account sign-in browser is unavailable.")
                }
                attempt = link
                let anchor = XCenterBrowserAnchor(window: window)
                let session = ASWebAuthenticationSession(url: link.url, callbackURLScheme: nil) { _, _ in
                    Task { @MainActor in
                        if attempt?.id == link.id, browser != nil { stopLinking() }
                    }
                }
                browserAnchor = anchor
                browser = session
                session.presentationContextProvider = anchor
                guard session.start() else { throw APIError.message("Could not open the sign-in browser.") }

                let deadline = Date().addingTimeInterval(600)
                while Date() < deadline {
                    try await Task.sleep(for: .seconds(2))
                    let status: XCenterLinkStatus = try await api.request(accountPath + "/link/" + link.id)
                    try Task.checkCancellation()
                    if status.state == "ready" {
                        proposedName = status.name
                        showingConfirmation = true
                        return
                    }
                    if status.state == "failed" { break }
                }
                throw APIError.message("Sign-in ended. Try connecting again.")
            } catch is CancellationError {
                // The existing Fetch session remains signed in.
            } catch {
                message = error.localizedDescription
                stopLinking()
            }
        }
    }

    private func stopLinking() {
        linking?.cancel()
        guard let pending = attempt else { return }
        attempt = nil
        Task {
            let _: EmptyResponse? = try? await api.request(accountPath + "/link/" + pending.id, method: "DELETE")
        }
    }

    private func approveLink() {
        guard let link = attempt else { return }
        perform {
            let _: EmptyResponse = try await api.request(accountPath + "/link/" + link.id, method: "POST")
            attempt = nil
            records = []
            cursor = nil
            try await reloadAccount()
        }
    }

    private func setChoices(settings: Bool, history: Bool) {
        perform {
            let _: EmptyResponse = try await api.send(accountPath + "/choices", method: "PUT",
                                                       object: ["settings": settings, "history": history])
            if !history { records = []; cursor = nil }
            try await reloadAccount()
        }
    }

    private func loadPreferences() async throws {
        let snapshot: XCenterPreferenceRecord = try await api.request(accountPath + "/preferences")
        guard let preferences = snapshot.preferences else {
            message = "No settings are saved to this account yet."
            return
        }
        automaticUpdates = preferences.automaticUpdates
        wifiOnly = preferences.wifiOnly
        defaultPreset = preferences.defaultPreset
        message = "Account settings applied."
    }

    private func writePreferences() async throws {
        let snapshot: XCenterPreferenceRecord = try await api.request(accountPath + "/preferences")
        let _: XCenterPreferenceRecord = try await api.send(accountPath + "/preferences", method: "PUT", object: [
            "revision": snapshot.revision,
            "preferences": ["automatic_updates": automaticUpdates, "wifi_only": wifiOnly, "default_preset": defaultPreset]
        ])
        message = "Settings saved to account."
    }

    private func syncHistory(cursor: String? = nil) async throws {
        let body: [String: Any] = cursor.map { ["cursor": $0] } ?? [:]
        let page: XCenterHistoryPage = try await api.send(accountPath + "/history", object: body)
        let previous = cursor == nil ? [] : records
        var combined = Dictionary(uniqueKeysWithValues: previous.map { ($0.id, $0) })
        for record in page.records { combined[record.id] = record }
        records = combined.values.sorted { $0.created > $1.created }
        self.cursor = page.cursor
        if page.moreToSync { message = "Some earlier downloads remain. Choose Sync history again to continue." }
    }
}

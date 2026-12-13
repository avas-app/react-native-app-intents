import AppIntents
import Foundation

private let reactNativeAppIntentsAppGroupInfoKey = "ReactNativeAppIntentsAppGroupIdentifier"
private let reactNativeAppIntentsAppGroupIdentifier: String? = "group.com.avasapp.appintents.example"
private let reactNativeAppIntentsPendingURLsKey = "ReactNativeAppIntentsPendingURLs"
private func reactNativeAppIntentsUserDefaults() -> UserDefaults {
  if let suiteName = reactNativeAppIntentsAppGroupIdentifier,
     let sharedDefaults = UserDefaults(suiteName: suiteName) {
    return sharedDefaults
  }

  if let suiteName = Bundle.main.object(forInfoDictionaryKey: reactNativeAppIntentsAppGroupInfoKey) as? String,
     let sharedDefaults = UserDefaults(suiteName: suiteName) {
    return sharedDefaults
  }

  return UserDefaults.standard
}
private func enqueueReactNativeAppIntentURL(_ url: URL) {
  guard
    let invocationId = URLComponents(url: url, resolvingAgainstBaseURL: false)?
      .queryItems?.first(where: { $0.name == "invocationId" })?.value,
    !invocationId.isEmpty
  else {
    return
  }

  let defaults = reactNativeAppIntentsUserDefaults()
  defaults.set(
    ["url": url.absoluteString, "createdAt": Date().timeIntervalSince1970],
    forKey: "\(reactNativeAppIntentsPendingURLsKey).\(invocationId)"
  )
  defaults.synchronize()
  NotificationCenter.default.post(name: Notification.Name("ReactNativeAppIntentsDidEnqueue"), object: nil)
}

private func reactNativeAppIntentsJSONObject<T: Encodable>(_ value: T) throws -> Any {
  let encoder = JSONEncoder()
  encoder.dateEncodingStrategy = .iso8601
  let data = try encoder.encode(value)
  return try JSONSerialization.jsonObject(with: data)
}

private func reactNativeAppIntentsJSONObject(fromJSONString json: String) throws -> Any {
  let data = Data(json.utf8)
  return try JSONSerialization.jsonObject(with: data)
}

private func reactNativeAppIntentsJSONString(_ payload: [String: Any]) throws -> String {
  let data = try JSONSerialization.data(withJSONObject: payload)
  return String(decoding: data, as: UTF8.self)
}

private func reactNativeAppIntentsFormat(_ resource: LocalizedStringResource, _ args: [String]) -> String {
  String(format: String(localized: resource), arguments: args.map { $0 as CVarArg })
}

// Native handlers for background intents. Register them before React Native starts.
struct ReactNativeAppIntentsEntityParam: @unchecked Sendable {
  let id: String
  let value: Any
}

enum ReactNativeAppIntentsHandlerResult: Sendable {
  case success(dialog: String?)
  case failure(message: String)
}

private enum ReactNativeAppIntentsHandlerError: LocalizedError {
  case failure(String)
  case timedOut

  var errorDescription: String? {
    switch self {
    case .failure(let message): return message
    case .timedOut: return "This took too long. Please try again."
    }
  }
}

private final class ReactNativeAppIntentsHandlerOnce: @unchecked Sendable {
  private let lock = NSLock()
  private var claimed = false

  func claim() -> Bool {
    lock.lock(); defer { lock.unlock() }
    if claimed { return false }
    claimed = true
    return true
  }
}

private final class ReactNativeAppIntentsHandlerTasks: @unchecked Sendable {
  private let lock = NSLock()
  private var cancelWorkTask: (@Sendable () -> Void)?
  private var cancelTimerTask: (@Sendable () -> Void)?
  private var cancelled = false

  func set(work: @escaping @Sendable () -> Void, timer: @escaping @Sendable () -> Void) {
    lock.lock()
    cancelWorkTask = work
    cancelTimerTask = timer
    let isCancelled = cancelled
    lock.unlock()
    if isCancelled { work(); timer() }
  }

  func cancelWork() {
    lock.lock(); cancelled = true; let task = cancelWorkTask; lock.unlock()
    task?()
  }

  func cancelTimer() {
    lock.lock(); let task = cancelTimerTask; lock.unlock()
    task?()
  }
}

// Runs `work` unstructured so a handler that never returns cannot block the timeout. The loser task is cancelled.
private func withReactNativeAppIntentsHandlerTimeout<T: Sendable>(seconds: Double, _ work: @escaping @Sendable () async throws -> T) async throws -> T {
  let once = ReactNativeAppIntentsHandlerOnce()
  let tasks = ReactNativeAppIntentsHandlerTasks()

  return try await withTaskCancellationHandler {
    try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<T, Error>) in
      let workTask = Task {
        do {
          let value = try await work()
          if once.claim() { tasks.cancelTimer(); continuation.resume(returning: value) }
        } catch {
          if once.claim() { tasks.cancelTimer(); continuation.resume(throwing: error) }
        }
      }

      let timerTask = Task {
        try? await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))
        if once.claim() {
          tasks.cancelWork()
          continuation.resume(throwing: ReactNativeAppIntentsHandlerError.timedOut)
        }
      }

      tasks.set(work: { workTask.cancel() }, timer: { timerTask.cancel() })
    }
  } onCancel: {
    tasks.cancelWork()
    tasks.cancelTimer()
  }
}

private func runReactNativeAppIntentsHandler<P: Sendable>(
  _ handler: @escaping @Sendable (P) async throws -> ReactNativeAppIntentsHandlerResult,
  params: P
) async throws -> String? {
  let result = try await withReactNativeAppIntentsHandlerTimeout(seconds: ReactNativeAppIntentsHandlers.timeoutSeconds) {
    try await handler(params)
  }

  switch result {
  case .success(let dialog): return dialog
  case .failure(let message): throw ReactNativeAppIntentsHandlerError.failure(message)
  }
}

struct CheckEtaIntentParams: Sendable {
  let order: ReactNativeAppIntentsEntityParam
  let note: String?
  let count: Int
  let window__start: Date
}

enum ReactNativeAppIntentsHandlers {
  private static let lock = NSLock()
  // Siri gives background intents roughly 30 seconds; stay under it.
  nonisolated(unsafe) static var timeoutSeconds: Double = 25

  nonisolated(unsafe) private static var checkEtaHandler: (@Sendable (CheckEtaIntentParams) async throws -> ReactNativeAppIntentsHandlerResult)?
  static func onCheckEta(_ handler: (@Sendable (CheckEtaIntentParams) async throws -> ReactNativeAppIntentsHandlerResult)?) {
    lock.lock(); defer { lock.unlock() }
    checkEtaHandler = handler
  }
  fileprivate static func checkEtaHandlerValue() -> (@Sendable (CheckEtaIntentParams) async throws -> ReactNativeAppIntentsHandlerResult)? {
    lock.lock(); defer { lock.unlock() }
    return checkEtaHandler
  }
}

@available(iOS 16.0, *)
struct OrderAppEntity: AppEntity {
  static let typeDisplayRepresentation = TypeDisplayRepresentation(name: "Order")
  static let defaultQuery = OrderEntityQuery()

  let id: String

  var displayRepresentation: DisplayRepresentation {
    OrderEntityCatalog.displayRepresentation(for: id)
  }
}

@available(iOS 16.0, *)
private struct OrderEntityRecord {
  let id: String
  let displayRepresentation: DisplayRepresentation
  let jsonValue: String
  let searchText: String
}

@available(iOS 16.0, *)
private enum OrderEntityCatalog {
  static let records: [OrderEntityRecord] = [
    OrderEntityRecord(
      id: "1",
      displayRepresentation: DisplayRepresentation(title: "Order 1"),
      jsonValue: "{\"orderNumber\":\"1\"}",
      searchText: "1 Order 1"
    ),
  ]
  static let recordsById: [String: OrderEntityRecord] = Dictionary(uniqueKeysWithValues: records.map { ($0.id, $0) })
  static let allEntities: [OrderAppEntity] = records.map { OrderAppEntity(id: $0.id) }

  static func displayRepresentation(for id: String) -> DisplayRepresentation {
    recordsById[id]?.displayRepresentation ?? DisplayRepresentation(title: "Unknown")
  }

  static func jsonValue(for id: String) throws -> String {
    guard let record = recordsById[id] else {
      throw NSError(
        domain: "ReactNativeAppIntents",
        code: 2,
        userInfo: [NSLocalizedDescriptionKey: "Could not resolve App Entity payload."]
      )
    }

    return record.jsonValue
  }

  static func entities(for identifiers: [String]) -> [OrderAppEntity] {
    identifiers.compactMap { recordsById[$0].map { OrderAppEntity(id: $0.id) } }
  }

  static func search(matching query: String) -> [OrderAppEntity] {
    if query.isEmpty {
      return allEntities
    }

    let normalizedQuery = query.lowercased()

    return records
      .filter { $0.searchText.lowercased().contains(normalizedQuery) }
      .map { OrderAppEntity(id: $0.id) }
  }
}

@available(iOS 16.0, *)
struct OrderEntityQuery: EntityQuery, EntityStringQuery {
  func entities(for identifiers: [String]) async throws -> [OrderAppEntity] {
    OrderEntityCatalog.entities(for: identifiers)
  }

  func suggestedEntities() async throws -> [OrderAppEntity] {
    OrderEntityCatalog.allEntities
  }

  func entities(matching string: String) async throws -> [OrderAppEntity] {
    OrderEntityCatalog.search(matching: string)
  }
}

@available(iOS 16.0, *)
struct CheckEtaIntent: AppIntent {
  static let title: LocalizedStringResource = "Check ETA"
  static let description = IntentDescription("")
  static let openAppWhenRun = false

  static var parameterSummary: some ParameterSummary {
    Summary("Check ETA \(\.$order) \(\.$note) \(\.$count) \(\.$window__start)")
  }

  @Parameter(
    title: "order",
  )
  var order: OrderAppEntity

  @Parameter(
    title: "note",
  )
  var note: String?

  @Parameter(
    title: "count",
  )
  var count: Int

  @Parameter(
    title: "start",
  )
  var window__start: Date

  func perform() async throws -> some IntentResult & ProvidesDialog {
    try await requestConfirmation(result: .result(dialog: IntentDialog(LocalizedStringResource(stringLiteral: reactNativeAppIntentsFormat(LocalizedStringResource(stringLiteral: "Check %1$@?"), [(note.map { $0 } ?? "")])))))

    if let handler = ReactNativeAppIntentsHandlers.checkEtaHandlerValue() {
      let params = CheckEtaIntentParams(order: ReactNativeAppIntentsEntityParam(id: order.id, value: try reactNativeAppIntentsJSONObject(fromJSONString: try OrderEntityCatalog.jsonValue(for: order.id))), note: note, count: count, window__start: window__start)
      let spoken = try await runReactNativeAppIntentsHandler(handler, params: params)
      if let spoken { return .result(dialog: IntentDialog(stringLiteral: spoken)) }
      return .result(dialog: IntentDialog("Checking."))
    }
    print("[ReactNativeAppIntents] No native handler registered for checkEta; queuing it for JS.")
    var payload: [String: Any] = [:]
    payload["order"] = try reactNativeAppIntentsJSONObject(fromJSONString: try OrderEntityCatalog.jsonValue(for: order.id))
    if let noteValue = note {
      payload["note"] = try reactNativeAppIntentsJSONObject(noteValue)
    }
    payload["count"] = try reactNativeAppIntentsJSONObject(count)
    var windowPayload: [String: Any] = [:]
    windowPayload["start"] = try reactNativeAppIntentsJSONObject(window__start)
    payload["window"] = windowPayload
    let payloadString = try reactNativeAppIntentsJSONString(payload)
    var components = URLComponents()
    components.scheme = "example"
    components.host = "app-intents"
    components.path = "/checkEta"
    components.queryItems = [
      URLQueryItem(name: "payload", value: payloadString),
      URLQueryItem(name: "invocationId", value: UUID().uuidString),
    ]

    guard let url = components.url else {
      throw NSError(
        domain: "ReactNativeAppIntents",
        code: 1,
        userInfo: [NSLocalizedDescriptionKey: "Could not create app-intents URL."]
      )
    }

    enqueueReactNativeAppIntentURL(url)
    return .result(dialog: IntentDialog("Checking."))
  }
}

@available(iOS 16.0, *)
struct OpenCheckoutIntent: AppIntent {
  static let title: LocalizedStringResource = "Open Checkout"
  static let description = IntentDescription("")
  static let openAppWhenRun = true

  func perform() async throws -> some IntentResult {
    let payloadString = "{}"
    var components = URLComponents()
    components.scheme = "example"
    components.host = "app-intents"
    components.path = "/openCheckout"
    components.queryItems = [
      URLQueryItem(name: "payload", value: payloadString),
      URLQueryItem(name: "invocationId", value: UUID().uuidString),
    ]

    guard let url = components.url else {
      throw NSError(
        domain: "ReactNativeAppIntents",
        code: 1,
        userInfo: [NSLocalizedDescriptionKey: "Could not create app-intents URL."]
      )
    }

    enqueueReactNativeAppIntentURL(url)
    return .result()
  }
}

@available(iOS 16.0, *)
struct PlainBackgroundIntent: AppIntent {
  static let title: LocalizedStringResource = "Plain Background"
  static let description = IntentDescription("")
  static let openAppWhenRun = false

  func perform() async throws -> some IntentResult {
    let payloadString = "{}"
    var components = URLComponents()
    components.scheme = "example"
    components.host = "app-intents"
    components.path = "/plainBackground"
    components.queryItems = [
      URLQueryItem(name: "payload", value: payloadString),
      URLQueryItem(name: "invocationId", value: UUID().uuidString),
    ]

    guard let url = components.url else {
      throw NSError(
        domain: "ReactNativeAppIntents",
        code: 1,
        userInfo: [NSLocalizedDescriptionKey: "Could not create app-intents URL."]
      )
    }

    enqueueReactNativeAppIntentURL(url)
    return .result()
  }
}

@available(iOS 16.0, *)
struct GeneratedAppShortcuts: AppShortcutsProvider {
  static var appShortcuts: [AppShortcut] {
    return [
    ]
  }
}

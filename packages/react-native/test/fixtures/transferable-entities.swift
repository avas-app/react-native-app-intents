import AppIntents
import CoreSpotlight
import CoreTransferable
import Foundation
import UIKit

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

private struct ReactNativeAppIntentsCatalogEntry {
  let id: String
  let title: String
  let subtitle: String?
  let synonyms: [String]
  let jsonValue: String
  let hideInSpotlight: Bool
  let fingerprint: String
  let transferText: String?
  let transferURL: String?
  let expiresAt: Double?
}

private final class ReactNativeAppIntentsCatalogCache: @unchecked Sendable {
  static let shared = ReactNativeAppIntentsCatalogCache()

  private let lock = NSLock()
  private var cache: [String: (json: String, entries: [ReactNativeAppIntentsCatalogEntry]?)] = [:]

  func entries(forKey key: String, json: String) -> [ReactNativeAppIntentsCatalogEntry]? {
    lock.lock()
    defer { lock.unlock() }

    if let cached = cache[key], cached.json == json {
      return cached.entries
    }

    let entries = reactNativeAppIntentsParseCatalog(json)
    cache[key] = (json, entries)
    return entries
  }
}

private func reactNativeAppIntentsCatalogEntries(forKey key: String) -> [ReactNativeAppIntentsCatalogEntry]? {
  guard let json = reactNativeAppIntentsUserDefaults().string(forKey: key) else {
    return nil
  }

  return ReactNativeAppIntentsCatalogCache.shared.entries(forKey: key, json: json)
}

private func reactNativeAppIntentsParseCatalog(_ json: String) -> [ReactNativeAppIntentsCatalogEntry]? {
  guard let items = try? JSONSerialization.jsonObject(with: Data(json.utf8)) as? [[String: Any]] else {
    return nil
  }

  return items.compactMap { item in
    guard
      let id = item["id"] as? String, !id.isEmpty,
      let title = item["title"] as? String,
      let value = item["value"],
      let valueData = try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys]),
      let itemData = try? JSONSerialization.data(withJSONObject: item.filter { $0.key != "expiresAt" }, options: [.sortedKeys])
    else {
      return nil
    }

    return ReactNativeAppIntentsCatalogEntry(
      id: id,
      title: title,
      subtitle: item["subtitle"] as? String,
      synonyms: (item["synonyms"] as? [String]) ?? [],
      jsonValue: String(decoding: valueData, as: UTF8.self),
      hideInSpotlight: (item["hideInSpotlight"] as? Bool) ?? false,
      fingerprint: String(decoding: itemData, as: UTF8.self),
      transferText: item["transferText"] as? String,
      transferURL: item["transferUrl"] as? String,
      expiresAt: (item["expiresAt"] as? NSNumber)?.doubleValue
    )
  }
}

@available(iOS 16.0, *)
struct LinkAppEntity: AppEntity {
  static let typeDisplayRepresentation = TypeDisplayRepresentation(name: "link")
  static let defaultQuery = LinkEntityQuery()

  let id: String

  var displayRepresentation: DisplayRepresentation {
    LinkEntityCatalog.displayRepresentation(for: id)
  }
}

@available(iOS 16.0, *)
extension LinkAppEntity: Transferable {
  private var transferURL: URL? {
    LinkEntityCatalog.record(for: id)?.transferURL.flatMap { URL(string: $0) }
  }

  static var transferRepresentation: some TransferRepresentation {
    ProxyRepresentation { (entity: LinkAppEntity) throws -> URL in
      guard let value = entity.transferURL else {
        throw CocoaError(.fileReadNoSuchFile)
      }
      return value
    }
    .exportingCondition { $0.transferURL != nil }
  }
}

@available(iOS 16.0, *)
private struct LinkEntityRecord {
  let id: String
  let displayRepresentation: DisplayRepresentation
  let jsonValue: String
  let searchText: String
  let hideInSpotlight: Bool
  let fingerprint: String
  let title: String
  let subtitle: String?
  let synonyms: [String]
  let transferText: String?
  let transferURL: String?
  let expiresAt: Double?

  init(
    id: String,
    displayRepresentation: DisplayRepresentation,
    jsonValue: String,
    searchText: String,
    hideInSpotlight: Bool,
    title: String,
    subtitle: String?,
    fingerprint: String,
    transferText: String?,
    transferURL: String?,
    expiresAt: Double? = nil
  ) {
    self.id = id
    self.displayRepresentation = displayRepresentation
    self.jsonValue = jsonValue
    self.searchText = searchText
    self.hideInSpotlight = hideInSpotlight
    self.title = title
    self.subtitle = subtitle
    self.synonyms = []
    self.fingerprint = fingerprint
    self.transferText = transferText
    self.transferURL = transferURL
    self.expiresAt = expiresAt
  }

  init(entry: ReactNativeAppIntentsCatalogEntry) {
    self.id = entry.id
    self.title = entry.title
    self.subtitle = entry.subtitle
    self.synonyms = entry.synonyms
    self.displayRepresentation = DisplayRepresentation(
      title: LocalizedStringResource(stringLiteral: entry.title),
      subtitle: entry.subtitle.map { LocalizedStringResource(stringLiteral: $0) }
    )
    self.jsonValue = entry.jsonValue
    self.searchText = ([entry.id, entry.title] + [entry.subtitle].compactMap { $0 } + entry.synonyms).joined(separator: " ")
    self.hideInSpotlight = entry.hideInSpotlight
    self.fingerprint = entry.fingerprint
    self.transferText = entry.transferText
    self.transferURL = entry.transferURL
    self.expiresAt = entry.expiresAt
  }
}

@available(iOS 16.0, *)
private enum LinkEntityCatalog {
  static let storeKey = "ReactNativeAppIntentsEntityCatalog.link"
  static let indexedKey = "ReactNativeAppIntentsIndexedEntities.link"
  static let seedRecords: [LinkEntityRecord] = [
  ]

  static var records: [LinkEntityRecord] {
    reactNativeAppIntentsCatalogEntries(forKey: storeKey)?.map { LinkEntityRecord(entry: $0) } ?? seedRecords
  }

  static func record(for id: String) -> LinkEntityRecord? {
    guard let entries = reactNativeAppIntentsCatalogEntries(forKey: storeKey) else {
      return seedRecords.first { $0.id == id }
    }

    return entries.first { $0.id == id }.map { LinkEntityRecord(entry: $0) }
  }

  static func displayRepresentation(for id: String) -> DisplayRepresentation {
    record(for: id)?.displayRepresentation ?? DisplayRepresentation(title: "Unknown")
  }

  static func jsonValue(for id: String) throws -> String {
    guard let record = record(for: id) else {
      throw NSError(
        domain: "ReactNativeAppIntents",
        code: 2,
        userInfo: [NSLocalizedDescriptionKey: "Could not resolve App Entity payload."]
      )
    }

    return record.jsonValue
  }

  static func entities(for identifiers: [String]) -> [LinkAppEntity] {
    let all = records
    return identifiers.compactMap { id in all.first { $0.id == id }.map { LinkAppEntity(id: $0.id) } }
  }

  static func search(matching query: String) -> [LinkAppEntity] {
    let all = records

    if query.isEmpty {
      return all.map { LinkAppEntity(id: $0.id) }
    }

    let normalizedQuery = query.lowercased()

    return all
      .filter { $0.searchText.lowercased().contains(normalizedQuery) }
      .map { LinkAppEntity(id: $0.id) }
  }
}

@available(iOS 16.0, *)
struct LinkEntityQuery: EntityQuery, EntityStringQuery {
  func entities(for identifiers: [String]) async throws -> [LinkAppEntity] {
    LinkEntityCatalog.entities(for: identifiers)
  }

  func suggestedEntities() async throws -> [LinkAppEntity] {
    LinkEntityCatalog.search(matching: "")
  }

  func entities(matching string: String) async throws -> [LinkAppEntity] {
    LinkEntityCatalog.search(matching: string)
  }
}

@available(iOS 16.0, *)
struct PlainAppEntity: AppEntity {
  static let typeDisplayRepresentation = TypeDisplayRepresentation(name: "plain")
  static let defaultQuery = PlainEntityQuery()

  let id: String

  var displayRepresentation: DisplayRepresentation {
    PlainEntityCatalog.displayRepresentation(for: id)
  }
}

@available(iOS 16.0, *)
private struct PlainEntityRecord {
  let id: String
  let displayRepresentation: DisplayRepresentation
  let jsonValue: String
  let searchText: String
  let hideInSpotlight: Bool
  let fingerprint: String
  let title: String
  let subtitle: String?
  let synonyms: [String]
  let transferText: String?
  let transferURL: String?
  let expiresAt: Double?

  init(
    id: String,
    displayRepresentation: DisplayRepresentation,
    jsonValue: String,
    searchText: String,
    hideInSpotlight: Bool,
    title: String,
    subtitle: String?,
    fingerprint: String,
    transferText: String?,
    transferURL: String?,
    expiresAt: Double? = nil
  ) {
    self.id = id
    self.displayRepresentation = displayRepresentation
    self.jsonValue = jsonValue
    self.searchText = searchText
    self.hideInSpotlight = hideInSpotlight
    self.title = title
    self.subtitle = subtitle
    self.synonyms = []
    self.fingerprint = fingerprint
    self.transferText = transferText
    self.transferURL = transferURL
    self.expiresAt = expiresAt
  }

  init(entry: ReactNativeAppIntentsCatalogEntry) {
    self.id = entry.id
    self.title = entry.title
    self.subtitle = entry.subtitle
    self.synonyms = entry.synonyms
    self.displayRepresentation = DisplayRepresentation(
      title: LocalizedStringResource(stringLiteral: entry.title),
      subtitle: entry.subtitle.map { LocalizedStringResource(stringLiteral: $0) }
    )
    self.jsonValue = entry.jsonValue
    self.searchText = ([entry.id, entry.title] + [entry.subtitle].compactMap { $0 } + entry.synonyms).joined(separator: " ")
    self.hideInSpotlight = entry.hideInSpotlight
    self.fingerprint = entry.fingerprint
    self.transferText = entry.transferText
    self.transferURL = entry.transferURL
    self.expiresAt = entry.expiresAt
  }
}

@available(iOS 16.0, *)
private enum PlainEntityCatalog {
  static let storeKey = "ReactNativeAppIntentsEntityCatalog.plain"
  static let indexedKey = "ReactNativeAppIntentsIndexedEntities.plain"
  static let seedRecords: [PlainEntityRecord] = [
  ]

  static var records: [PlainEntityRecord] {
    reactNativeAppIntentsCatalogEntries(forKey: storeKey)?.map { PlainEntityRecord(entry: $0) } ?? seedRecords
  }

  static func record(for id: String) -> PlainEntityRecord? {
    guard let entries = reactNativeAppIntentsCatalogEntries(forKey: storeKey) else {
      return seedRecords.first { $0.id == id }
    }

    return entries.first { $0.id == id }.map { PlainEntityRecord(entry: $0) }
  }

  static func displayRepresentation(for id: String) -> DisplayRepresentation {
    record(for: id)?.displayRepresentation ?? DisplayRepresentation(title: "Unknown")
  }

  static func jsonValue(for id: String) throws -> String {
    guard let record = record(for: id) else {
      throw NSError(
        domain: "ReactNativeAppIntents",
        code: 2,
        userInfo: [NSLocalizedDescriptionKey: "Could not resolve App Entity payload."]
      )
    }

    return record.jsonValue
  }

  static func entities(for identifiers: [String]) -> [PlainAppEntity] {
    let all = records
    return identifiers.compactMap { id in all.first { $0.id == id }.map { PlainAppEntity(id: $0.id) } }
  }

  static func search(matching query: String) -> [PlainAppEntity] {
    let all = records

    if query.isEmpty {
      return all.map { PlainAppEntity(id: $0.id) }
    }

    let normalizedQuery = query.lowercased()

    return all
      .filter { $0.searchText.lowercased().contains(normalizedQuery) }
      .map { PlainAppEntity(id: $0.id) }
  }
}

@available(iOS 16.0, *)
struct PlainEntityQuery: EntityQuery, EntityStringQuery {
  func entities(for identifiers: [String]) async throws -> [PlainAppEntity] {
    PlainEntityCatalog.entities(for: identifiers)
  }

  func suggestedEntities() async throws -> [PlainAppEntity] {
    PlainEntityCatalog.search(matching: "")
  }

  func entities(matching string: String) async throws -> [PlainAppEntity] {
    PlainEntityCatalog.search(matching: string)
  }
}

@available(iOS 16.0, *)
struct StopAppEntity: AppEntity {
  static let typeDisplayRepresentation = TypeDisplayRepresentation(name: "stop")
  static let defaultQuery = StopEntityQuery()

  let id: String

  var displayRepresentation: DisplayRepresentation {
    StopEntityCatalog.displayRepresentation(for: id)
  }
}

@available(iOS 16.0, *)
extension StopAppEntity: Transferable {
  private var transferText: String? {
    StopEntityCatalog.recordsById[id]?.transferText
  }

  private var transferURL: URL? {
    StopEntityCatalog.recordsById[id]?.transferURL.flatMap { URL(string: $0) }
  }

  static var transferRepresentation: some TransferRepresentation {
    ProxyRepresentation { (entity: StopAppEntity) throws -> String in
      guard let value = entity.transferText else {
        throw CocoaError(.fileReadNoSuchFile)
      }
      return value
    }
    .exportingCondition { $0.transferText != nil }
    ProxyRepresentation { (entity: StopAppEntity) throws -> URL in
      guard let value = entity.transferURL else {
        throw CocoaError(.fileReadNoSuchFile)
      }
      return value
    }
    .exportingCondition { $0.transferURL != nil }
  }
}

@available(iOS 16.0, *)
private struct StopEntityRecord {
  let id: String
  let displayRepresentation: DisplayRepresentation
  let jsonValue: String
  let searchText: String
  let transferText: String?
  let transferURL: String?
}

@available(iOS 16.0, *)
private enum StopEntityCatalog {
  static let records: [StopEntityRecord] = [
    StopEntityRecord(
      id: "1",
      displayRepresentation: DisplayRepresentation(title: "Trip 1"),
      jsonValue: "{\"tripId\":\"1\"}",
      searchText: "1 Trip 1",
      transferText: "Trip \"1\"",
      transferURL: "https://example.com/t/1"
    ),
    StopEntityRecord(
      id: "2",
      displayRepresentation: DisplayRepresentation(title: "Trip 2"),
      jsonValue: "{\"tripId\":\"2\"}",
      searchText: "2 Trip 2",
      transferText: "Trip \"2\"",
      transferURL: nil
    ),
  ]
  static let recordsById: [String: StopEntityRecord] = Dictionary(uniqueKeysWithValues: records.map { ($0.id, $0) })
  static let allEntities: [StopAppEntity] = records.map { StopAppEntity(id: $0.id) }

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

  static func entities(for identifiers: [String]) -> [StopAppEntity] {
    identifiers.compactMap { recordsById[$0].map { StopAppEntity(id: $0.id) } }
  }

  static func search(matching query: String) -> [StopAppEntity] {
    if query.isEmpty {
      return allEntities
    }

    let normalizedQuery = query.lowercased()

    return records
      .filter { $0.searchText.lowercased().contains(normalizedQuery) }
      .map { StopAppEntity(id: $0.id) }
  }
}

@available(iOS 16.0, *)
struct StopEntityQuery: EntityQuery, EntityStringQuery {
  func entities(for identifiers: [String]) async throws -> [StopAppEntity] {
    StopEntityCatalog.entities(for: identifiers)
  }

  func suggestedEntities() async throws -> [StopAppEntity] {
    StopEntityCatalog.allEntities
  }

  func entities(matching string: String) async throws -> [StopAppEntity] {
    StopEntityCatalog.search(matching: string)
  }
}

@available(iOS 16.0, *)
struct TripAppEntity: AppEntity {
  static let typeDisplayRepresentation = TypeDisplayRepresentation(name: "trip")
  static let defaultQuery = TripEntityQuery()

  let id: String

  var displayRepresentation: DisplayRepresentation {
    TripEntityCatalog.displayRepresentation(for: id)
  }
}

@available(iOS 16.0, *)
extension TripAppEntity: Transferable {
  private var transferText: String? {
    TripEntityCatalog.record(for: id)?.transferText
  }

  private var transferURL: URL? {
    TripEntityCatalog.record(for: id)?.transferURL.flatMap { URL(string: $0) }
  }

  static var transferRepresentation: some TransferRepresentation {
    ProxyRepresentation { (entity: TripAppEntity) throws -> String in
      guard let value = entity.transferText else {
        throw CocoaError(.fileReadNoSuchFile)
      }
      return value
    }
    .exportingCondition { $0.transferText != nil }
    ProxyRepresentation { (entity: TripAppEntity) throws -> URL in
      guard let value = entity.transferURL else {
        throw CocoaError(.fileReadNoSuchFile)
      }
      return value
    }
    .exportingCondition { $0.transferURL != nil }
  }
}

@available(iOS 16.0, *)
private struct TripEntityRecord {
  let id: String
  let displayRepresentation: DisplayRepresentation
  let jsonValue: String
  let searchText: String
  let hideInSpotlight: Bool
  let fingerprint: String
  let title: String
  let subtitle: String?
  let synonyms: [String]
  let transferText: String?
  let transferURL: String?
  let expiresAt: Double?

  init(
    id: String,
    displayRepresentation: DisplayRepresentation,
    jsonValue: String,
    searchText: String,
    hideInSpotlight: Bool,
    title: String,
    subtitle: String?,
    fingerprint: String,
    transferText: String?,
    transferURL: String?,
    expiresAt: Double? = nil
  ) {
    self.id = id
    self.displayRepresentation = displayRepresentation
    self.jsonValue = jsonValue
    self.searchText = searchText
    self.hideInSpotlight = hideInSpotlight
    self.title = title
    self.subtitle = subtitle
    self.synonyms = []
    self.fingerprint = fingerprint
    self.transferText = transferText
    self.transferURL = transferURL
    self.expiresAt = expiresAt
  }

  init(entry: ReactNativeAppIntentsCatalogEntry) {
    self.id = entry.id
    self.title = entry.title
    self.subtitle = entry.subtitle
    self.synonyms = entry.synonyms
    self.displayRepresentation = DisplayRepresentation(
      title: LocalizedStringResource(stringLiteral: entry.title),
      subtitle: entry.subtitle.map { LocalizedStringResource(stringLiteral: $0) }
    )
    self.jsonValue = entry.jsonValue
    self.searchText = ([entry.id, entry.title] + [entry.subtitle].compactMap { $0 } + entry.synonyms).joined(separator: " ")
    self.hideInSpotlight = entry.hideInSpotlight
    self.fingerprint = entry.fingerprint
    self.transferText = entry.transferText
    self.transferURL = entry.transferURL
    self.expiresAt = entry.expiresAt
  }
}

@available(iOS 16.0, *)
private enum TripEntityCatalog {
  static let storeKey = "ReactNativeAppIntentsEntityCatalog.trip"
  static let indexedKey = "ReactNativeAppIntentsIndexedEntities.trip"
  static let seedRecords: [TripEntityRecord] = [
  ]

  static var records: [TripEntityRecord] {
    reactNativeAppIntentsCatalogEntries(forKey: storeKey)?.map { TripEntityRecord(entry: $0) } ?? seedRecords
  }

  static func record(for id: String) -> TripEntityRecord? {
    guard let entries = reactNativeAppIntentsCatalogEntries(forKey: storeKey) else {
      return seedRecords.first { $0.id == id }
    }

    return entries.first { $0.id == id }.map { TripEntityRecord(entry: $0) }
  }

  static func displayRepresentation(for id: String) -> DisplayRepresentation {
    record(for: id)?.displayRepresentation ?? DisplayRepresentation(title: "Unknown")
  }

  static func jsonValue(for id: String) throws -> String {
    guard let record = record(for: id) else {
      throw NSError(
        domain: "ReactNativeAppIntents",
        code: 2,
        userInfo: [NSLocalizedDescriptionKey: "Could not resolve App Entity payload."]
      )
    }

    return record.jsonValue
  }

  static func entities(for identifiers: [String]) -> [TripAppEntity] {
    let all = records
    return identifiers.compactMap { id in all.first { $0.id == id }.map { TripAppEntity(id: $0.id) } }
  }

  static func search(matching query: String) -> [TripAppEntity] {
    let all = records

    if query.isEmpty {
      return all.map { TripAppEntity(id: $0.id) }
    }

    let normalizedQuery = query.lowercased()

    return all
      .filter { $0.searchText.lowercased().contains(normalizedQuery) }
      .map { TripAppEntity(id: $0.id) }
  }
}

@available(iOS 16.0, *)
struct TripEntityQuery: EntityQuery, EntityStringQuery {
  func entities(for identifiers: [String]) async throws -> [TripAppEntity] {
    TripEntityCatalog.entities(for: identifiers)
  }

  func suggestedEntities() async throws -> [TripAppEntity] {
    TripEntityCatalog.search(matching: "")
  }

  func entities(matching string: String) async throws -> [TripAppEntity] {
    TripEntityCatalog.search(matching: string)
  }
}

@available(iOS 16.0, *)
struct GeneratedAppShortcuts: AppShortcutsProvider {
  static var appShortcuts: [AppShortcut] {
    return [
    ]
  }
}

private struct ReactNativeAppIntentsSyncTimeout: LocalizedError {
  var errorDescription: String? { "The catalog sync did not finish in time." }
}

private enum ReactNativeAppIntentsSyncState {
  private static let lock = NSLock()
  nonisolated(unsafe) private static var latest = 0
  private static let rebuildKey = "ReactNativeAppIntentsNeedsRebuild"

  static func begin() -> Int {
    lock.lock(); defer { lock.unlock() }
    latest += 1
    return latest
  }

  static func isCurrent(_ generation: Int) -> Bool {
    lock.lock(); defer { lock.unlock() }
    return generation == latest
  }

  // Kept in UserDefaults so a failed sync is still repaired after a restart.
  static func markNeedsRebuild(_ entityIds: [String]) {
    lock.lock(); defer { lock.unlock() }
    let defaults = reactNativeAppIntentsUserDefaults()
    let marked = Set(defaults.stringArray(forKey: rebuildKey) ?? []).union(entityIds)
    defaults.set(Array(marked), forKey: rebuildKey)
  }

  static func needsRebuild(_ entityId: String) -> Bool {
    lock.lock(); defer { lock.unlock() }
    return (reactNativeAppIntentsUserDefaults().stringArray(forKey: rebuildKey) ?? []).contains(entityId)
  }

  // A late success from a timed-out sync must not clear a mark a newer sync still relies on.
  static func clearRebuild(_ entityId: String, generation: Int) {
    lock.lock(); defer { lock.unlock() }
    guard generation == latest else { return }
    let defaults = reactNativeAppIntentsUserDefaults()
    defaults.set((defaults.stringArray(forKey: rebuildKey) ?? []).filter { $0 != entityId }, forKey: rebuildKey)
  }
}

// Runs `work` unstructured so a call that never returns cannot block the timeout; its late result is ignored.
private func withReactNativeAppIntentsTimeout(seconds: Double, _ work: @escaping @Sendable () async throws -> Void) async throws {
  try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
    let once = ReactNativeAppIntentsOnce()

    Task {
      do {
        try await work()
        if once.claim() { continuation.resume() }
      } catch {
        if once.claim() { continuation.resume(throwing: error) }
      }
    }

    Task {
      try? await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))
      if once.claim() { continuation.resume(throwing: ReactNativeAppIntentsSyncTimeout()) }
    }
  }
}

private final class ReactNativeAppIntentsOnce: @unchecked Sendable {
  private let lock = NSLock()
  private var claimed = false

  func claim() -> Bool {
    lock.lock(); defer { lock.unlock() }
    if claimed { return false }
    claimed = true
    return true
  }
}

private actor ReactNativeAppIntentsSyncGate {
  private var busy = false
  private var waiters: [CheckedContinuation<Void, Never>] = []

  func acquire() async {
    if busy {
      await withCheckedContinuation { waiters.append($0) }
    } else {
      busy = true
    }
  }

  func release() {
    if waiters.isEmpty {
      busy = false
    } else {
      waiters.removeFirst().resume()
    }
  }
}

@available(iOS 16.0, *)
private func reactNativeAppIntentsEntityIdentifier(_ entityId: String, _ id: String) -> EntityIdentifier? {
  switch entityId {
  case "link":
    return EntityIdentifier(for: LinkAppEntity.self, identifier: id)
  case "plain":
    return EntityIdentifier(for: PlainAppEntity.self, identifier: id)
  case "stop":
    return EntityIdentifier(for: StopAppEntity.self, identifier: id)
  case "trip":
    return EntityIdentifier(for: TripAppEntity.self, identifier: id)
  default:
    return nil
  }
}

@objc(ReactNativeAppIntentsGeneratedBridge)
final class ReactNativeAppIntentsGeneratedBridge: NSObject {
  @objc static func catalogDidChange(_ entityId: String, completion: @escaping (NSError?) -> Void) {
    Task {
      do {
        try await syncCatalog(entityId: entityId, rebuild: false)
        completion(nil)
      } catch {
        completion(error as NSError)
      }
    }
  }

  @objc static func reindex(_ entityId: String?, completion: @escaping (NSError?) -> Void) {
    Task {
      do {
        try await syncCatalog(entityId: entityId, rebuild: true)
        completion(nil)
      } catch {
        completion(error as NSError)
      }
    }
  }

  private static let syncGate = ReactNativeAppIntentsSyncGate()
  private static let spotlightEntityIds: [String] = []
  nonisolated(unsafe) private static var onscreenOwners: [(token: String, entityId: String, id: String)] = []

  fileprivate static func syncCatalog(entityId: String?, rebuild: Bool) async throws {
    await syncGate.acquire()

    // A timed-out or failed sync may have left Spotlight half-updated, so the next one for that entity rebuilds.
    let generation = ReactNativeAppIntentsSyncState.begin()

    do {
      try await withReactNativeAppIntentsTimeout(seconds: 30) {
        try await syncCatalogUnlocked(entityId: entityId, rebuild: rebuild, generation: generation)
      }
      await syncGate.release()
    } catch {
      // A timeout leaves the background work running; a failure may have indexed part of a batch.
      if error is ReactNativeAppIntentsSyncTimeout {
        ReactNativeAppIntentsSyncState.markNeedsRebuild(entityId.map { [$0] } ?? spotlightEntityIds)
      }

      await syncGate.release()
      throw error
    }
  }

  private static func syncCatalogUnlocked(entityId: String?, rebuild: Bool, generation: Int) async throws {
    if #available(iOS 16.0, *) {
      GeneratedAppShortcuts.updateAppShortcutParameters()
    }
  }

  @objc static func start() {
  }

  @objc static func setOnscreenEntity(_ token: String, entityId: String?, id: String?) {
    DispatchQueue.main.async {
      onscreenOwners.removeAll { $0.token == token }

      if let entityId, let id {
        onscreenOwners.append((token: token, entityId: entityId, id: id))
      }

      guard #available(iOS 18.2, *) else {
        return
      }

      let root = UIApplication.shared.connectedScenes
        .compactMap { $0 as? UIWindowScene }
        .flatMap { $0.windows }
        .first { $0.isKeyWindow }?
        .rootViewController

      guard let root else {
        return
      }

      if let owner = onscreenOwners.last, let identifier = reactNativeAppIntentsEntityIdentifier(owner.entityId, owner.id) {
        let activity = NSUserActivity(activityType: "ReactNativeAppIntents.onscreenEntity")
        activity.appEntityIdentifier = identifier
        root.userActivity = activity
        activity.becomeCurrent()
      } else if let activity = root.userActivity {
        activity.appEntityIdentifier = nil
        activity.resignCurrent()
        root.userActivity = nil
      }
    }
  }

  @objc static func setEntityIdentifier(on view: UIView, entityId: String?, id: String?) {
    DispatchQueue.main.async {
      guard #available(iOS 18.4, *) else {
        return
      }

      if let entityId, let id {
        view.appEntityIdentifier = reactNativeAppIntentsEntityIdentifier(entityId, id)
      } else {
        view.appEntityIdentifier = nil
      }
    }
  }
}

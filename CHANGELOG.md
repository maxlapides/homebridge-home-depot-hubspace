# Changelog

## Unreleased

### Added
- Battery level and low battery warning for doors with privacy glass.
- The `privacyGlass` setting, which can show these doors as a window shade instead of a switch.

### Changed
- Doors with privacy glass show a manufacturer and model instead of "TBD".

## 3.0.0

The connection handling is rewritten so that the plugin recovers from every outage without a restart. Accessories, rooms and automations are kept when upgrading from 2.x.

### Fixed
- A request to Hubspace that never got an answer blocked all later requests until Homebridge was restarted.
- If Hubspace could not be reached while Homebridge was starting, the plugin never tried again.
- A failed device list removed all accessories from HomeKit, including their rooms and automations.
- Failed commands were reported to HomeKit as successful.
- Expired sessions led to a new password login, and a login email, instead of being renewed.
- Error messages were often `undefined`, and network problems were reported as a wrong password.
- The saturation of colored lights was read incorrectly.

### Added
- State is refreshed every minute, so changes made outside HomeKit show up.
- Devices that are offline show "No Response".
- Color temperature for lights, and landscape transformers.
- Node.js 24 and 26.

### Changed
- Requires Node.js 22 or later and Homebridge 1.8 or later.
- The `loginBuffer` setting is no longer used.
- There are no runtime dependencies.

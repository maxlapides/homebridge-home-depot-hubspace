<p align="center">
    <img src="https://github.com/homebridge/branding/raw/latest/logos/homebridge-wordmark-logo-vertical.png" width="150" style="max-width: 100%;">
</p>

<span align="center">
  
  # Homebridge Hubspace

</span>

# About plugin
Hubspace is a platform for a range of devices sold at Home Depot. This plugin lets you control them from HomeKit.

It is built to stay connected. State is refreshed every minute, every request has a time limit, and after an outage the plugin reconnects by itself within about a minute. While a device cannot be reached, the Home app shows "No Response" instead of a state that may be wrong.

Requires Homebridge 1.8 or later (including 2.x) and Node.js 22, 24 or 26.

# Settings
| Setting | Description |
| --- | --- |
| `username`, `password` | Your Hubspace login. |
| `pollInterval` | Seconds between checks for changes made outside HomeKit. Default 60, minimum 15. |
| `privacyGlass` | What Feather River doors with privacy glass appear as: `switch` (default) or `shade`. |

The plugin logs in with your password once and then renews that session, because Hubspace sends an email for every new login. The session is stored in `hubspace-session.json` in the Homebridge storage folder. Accounts with two-factor authentication are not supported.

# History
This is a fork of [fiestachickens/homebridge-home-depot-hubspace](https://github.com/fiestachickens/homebridge-home-depot-hubspace), which is a fork of [sajmonr/homebridge-hubspace](https://github.com/sajmonr/homebridge-hubspace). Color temperature support is based on work by [jayteedolan](https://github.com/jayteedolan/homebridge-home-depot-hubspace), and landscape transformer support on work by [dorianperkins](https://github.com/dorianperkins/homebridge-hubspace). Saving the session across restarts and detecting offline devices follow [XenuIsWatching](https://github.com/XenuIsWatching/homebridge-hubspace).

For locks, water timers, leak sensors or two-factor authentication, see [homebridge-hubspace-platform](https://github.com/ctrlcmdshft/homebridge-hubspace-platform).

# Disclaimer
I do not own any rights to Hubspace. Any work published here is solely for my own convenience. I am not making any guarantees about the code or products referenced here.

# Tested products
Below you can find a table of products that have been tested with this plugin. Some products share similarities among one another (e.g. lights), however, that does not guarantee that they will all work.

Not all features for all products are implemented. Please see the functions below of what is implemented. If you need a feature that is not implemented create an issue for it.

| Product | Functions supported |
| --- | --- |
| [Universal Smart Wi-Fi 4-Speed Ceiling Fan](https://www.homedepot.com/p/Hampton-Bay-Universal-Smart-Wi-Fi-4-Speed-Ceiling-Fan-White-Remote-Control-For-Use-Only-With-AC-Motor-Fans-Powered-by-Hubspace-76278/315169181?) | <ul><li>Light on/off</li><li>Fan on/off</li><li>Light brightness</li><li>Fan speed</li></ul> |
| [Defiant Smart Plug](https://www.homedepot.com/p/Defiant-15-Amp-120-Volt-Smart-Wi-Fi-Bluetooth-Plug-with-1-Outlet-Powered-by-Hubspace-HPPA11AWB/315636834) | <ul><li>Power on/off</li></ul> |
| [Commercial Electric Single Pole Switch](https://www.homedepot.com/p/Commercial-Electric-15-Amp-Single-Pole-White-Smart-Light-Switch-with-Wi-Fi-and-Bluetooth-Technology-Powered-by-Hubspace-1-Pack-HPSA11CWB/320313682) | <ul><li>Power on/off</li></ul> |

Feather River doors with switchable privacy glass appear as a switch that is on while the glass is clear, together with their battery level. With `privacyGlass` set to `shade` they appear as a window shade instead, which is open while the glass is clear. HomeKit treats that as a new control, so the door has to be added to its scenes and automations again after changing the setting.

Landscape transformers and color temperature are implemented but have not been tested on real devices by the maintainer.

# Development
`npm test` runs the plugin against a simulated cloud, including outages. `npm run lint` and `npm run typecheck` check the code, and `npm run build` compiles it.

There is no official documentation for Hubspace products. Under the hood they use Afero cloud as the mechanism that controls the products. Any functionality here is gained by experimenting with various functions of the devices. Afero provides simple explanation of [their APIs](https://developer.afero.io/API-DeviceEndpoints), however, this is in no way comprehensive.

If you find that a product does not work as intended, or you want to request a new product, please create a ticket for it in the issues section. You are always more than welcome to create a PR with any fixes or additions to the plugin.

## Guidelines

Any code you submit must be readable, be properly commented where necessary, and follow some common sense code quality.

This is a TypeScript project, therefore, TypeScript naming conventions must be followed, unless otherwise specified. Some basic naming conventions are below.

1. Use PascalCase for type names.
1. Do not use I as a prefix for interface names.
1. Use camelCase for function names.
1. Use camelCase for property names and local variables.
1. Use # for private fields.
1. Use whole words in names when possible. Only use abbreviations where their use is common and obvious.

Any ESLint issues need to be resolved before code can be merged. `npm run prepublishOnly` runs every check.

## Adding new features
To add new features to the do the following:
1. Create an issue for the feature (unless there is an issue already)
1. Assign the issue to yourself
1. Create a new branch for the issue and name is as _{issue number}-{issue description}_ (e.g. 6-add-laser-support)
1. Once ready issue a PR that is linked to the issue

## Development authentication
Hubspace platform uses [Keycloak](https://www.keycloak.org) for authentication. To develop new features you will need to request JWT from Keycloak to authenticate your requests against the platform.

To get the token send HTTP request with `x-www-form-urlencoded` body to the URL below.
```
POST https://accounts.hubspaceconnect.com/auth/realms/thd/protocol/openid-connect/token
```

Your payload should include the following fields.

| Key | Value |
| --- | --- |
| grant_type | password |
| client_id | hubspace_android |
| username | YOUR_USERNAME |
| password | YOUR_PASSWORD |

Once you receive the token you can make request to Afero with it to investigate the devices and commands.

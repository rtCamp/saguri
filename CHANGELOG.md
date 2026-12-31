# Changelog

All notable changes to this project are documented in this file. The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

<!-- release-please writes each release below from the Conventional Commit subjects merged to main, so don't add entries here by hand. -->

## [1.1.0](https://github.com/rtCamp/saguri/compare/v1.0.0...v1.1.0) (2026-12-31)


### Added

* **cli:** draw path, trace, impact and flow as Mermaid diagrams ([8fcd2d7](https://github.com/rtCamp/saguri/commit/8fcd2d7102c812127401d3d08c57c07bfa74dd34))
* **cli:** draw path, trace, impact and flow as Mermaid diagrams ([fcc1ced](https://github.com/rtCamp/saguri/commit/fcc1cedaf50c4277222b0001a66feda76f023c22))
* **frappe:** connect frontend calls to the Python methods they run ([e17cc35](https://github.com/rtCamp/saguri/commit/e17cc35b6fea245ae08f14e3d851c4cd6da921cd))
* **frappe:** connect frontend calls to the Python methods they run ([8b38eab](https://github.com/rtCamp/saguri/commit/8b38eab3db5768e0557a73735c1641d14ebad86f))
* **frappe:** connect realtime events to their listeners ([770ff13](https://github.com/rtCamp/saguri/commit/770ff134935d65c722036f80b6d5fe3e1390ebea))
* **frappe:** connect realtime events to their listeners ([9772d65](https://github.com/rtCamp/saguri/commit/9772d65909c1b882f9c40abe307da803137ff460))
* **frappe:** connect saving a document to the code it triggers ([25f9013](https://github.com/rtCamp/saguri/commit/25f9013aa5d6c1bc8080fc40e65cf016020a0d75))
* **frappe:** connect saving a document to the code it triggers ([824bc39](https://github.com/rtCamp/saguri/commit/824bc3986bdbf4cf46a57391e13979eea3faf649))
* **frappe:** detect DocTypes used in raw SQL ([73cc419](https://github.com/rtCamp/saguri/commit/73cc4194b941178b190211999d6c759b12408f92))
* **frappe:** detect DocTypes used in raw SQL ([283829a](https://github.com/rtCamp/saguri/commit/283829a5dc9432d71a0a849bd01115e2df20d059))
* **frappe:** follow cached, last, single and count reads, and writes through saved documents ([0906e77](https://github.com/rtCamp/saguri/commit/0906e77e3a39954d85adcf35e02b80cbaba7a510))
* **frappe:** follow cached, last, single and count reads, and writes through saved documents ([5b6c55c](https://github.com/rtCamp/saguri/commit/5b6c55ce16c1c0e7fd082456f7bd5680473ad067))
* **wordpress:** connect AJAX requests to their PHP handlers ([4a27563](https://github.com/rtCamp/saguri/commit/4a27563585bc4cabbc167b2847480f2765295312))
* **wordpress:** connect AJAX requests to their PHP handlers ([45a4c4b](https://github.com/rtCamp/saguri/commit/45a4c4b9dac9f9f6f8657fdac6613b6239ffcd1c))
* **wordpress:** connect callbacks passed to WordPress functions ([f29f910](https://github.com/rtCamp/saguri/commit/f29f910e1b7b2a9be6eefa0ef015a4791042d603))
* **wordpress:** connect callbacks passed to WordPress functions ([09af8c7](https://github.com/rtCamp/saguri/commit/09af8c731c480f75ac83ab809a2695837cb72b9e))
* **wordpress:** connect JavaScript REST calls to their PHP callbacks ([2beb1da](https://github.com/rtCamp/saguri/commit/2beb1da6b51e2a73471eb700ef439451c9a29fb9))
* **wordpress:** connect JavaScript REST calls to their PHP callbacks ([68119c2](https://github.com/rtCamp/saguri/commit/68119c27503f32ccab12a58d8bf11114f1e7c8b3))
* **wordpress:** cover more data functions ([ddef166](https://github.com/rtCamp/saguri/commit/ddef1661c061c42148e521be5d7a5aee30423f6c))
* **wordpress:** cover more data functions ([fa80f86](https://github.com/rtCamp/saguri/commit/fa80f8603e4acae8ce1ba0f215effd5bab7f6ff2))
* **wordpress:** find REST routes registered from a list ([3fc29cc](https://github.com/rtCamp/saguri/commit/3fc29cc9954d58153b97f826c2298789ccc2a2fc))
* **wordpress:** find REST routes registered from a list ([1238a7b](https://github.com/rtCamp/saguri/commit/1238a7be97e75451c15661bcb358404c5c19a647))
* **wordpress:** recognise names that are partly built in code ([0021978](https://github.com/rtCamp/saguri/commit/0021978a51b07bad6999e554a8a33133185e62d8))
* **wordpress:** recognise names that are partly built in code ([2c7fe9e](https://github.com/rtCamp/saguri/commit/2c7fe9e64366cde9a192dfa6ad8328a2119448c1))


### Fixed

* **cli:** keep commands working when the usage file is cut short ([a4c600a](https://github.com/rtCamp/saguri/commit/a4c600a031a8fd60974223c9f83f924125bc87c8))
* **cli:** keep commands working when the usage file is cut short ([e4d9478](https://github.com/rtCamp/saguri/commit/e4d9478347b7a24881e496a7d1591718a2279c9f))
* **core:** stop hiding long class and hook names as secrets ([1a22ba5](https://github.com/rtCamp/saguri/commit/1a22ba593338663201e2fbe412f39e48ed7482da))
* **core:** stop hiding long class and hook names as secrets ([012b5d5](https://github.com/rtCamp/saguri/commit/012b5d5b65319bd0d2c602939394a86aedac323e))
* **frappe:** find background jobs however they are queued ([e617521](https://github.com/rtCamp/saguri/commit/e6175210f3ffc537b3701db84948a0de5a1ba206))
* **frappe:** find background jobs however they are queued ([2bcc901](https://github.com/rtCamp/saguri/commit/2bcc901c9cf44d5dba966c9a7293078419809029))
* **frappe:** keep a DocType's schema when another DocType links to it ([c589db3](https://github.com/rtCamp/saguri/commit/c589db3fd2399b9de1ca76e805ed3c54d94602ed))
* **frappe:** keep a DocType's schema when another DocType links to it ([e71c3f9](https://github.com/rtCamp/saguri/commit/e71c3f9ec3b68bad410f0fa00698af554bd7bdef))
* **frappe:** keep the original name of an overridden method ([fc27a8e](https://github.com/rtCamp/saguri/commit/fc27a8e5ee50847acce44f28abb83fb47c89bc10))
* **frappe:** keep the original name of an overridden method ([f066cd1](https://github.com/rtCamp/saguri/commit/f066cd128af833f2535653760feb7ce3f9698038))
* **frappe:** read every kind of entry in hooks.py ([257130e](https://github.com/rtCamp/saguri/commit/257130e9f113f1034e1ae8b9906c4e0ded3223b7))
* **frappe:** read every kind of entry in hooks.py ([8fb5e94](https://github.com/rtCamp/saguri/commit/8fb5e948ad4748bf71bebc52e0a8d8685a6e560d))
* ignore comments between call arguments ([8a5e807](https://github.com/rtCamp/saguri/commit/8a5e807d2e00494d743d4108d56bd04ba68a22f7))
* ignore comments between call arguments ([3fb8ee8](https://github.com/rtCamp/saguri/commit/3fb8ee8882dfc4cf533f45d50a171c97bc14d41c))
* index and search unusual text in linear time ([d474be8](https://github.com/rtCamp/saguri/commit/d474be86d4eacd028065bf470a3da6457d5cb324))
* **install:** leave no backup files or full paths behind ([7f08a71](https://github.com/rtCamp/saguri/commit/7f08a7194a8c2b2203c8979292a288bef6367dc7))
* **install:** leave no backup files or full paths behind ([b4de6b0](https://github.com/rtCamp/saguri/commit/b4de6b00e8d0cb27ecb4008cd6800d335bcff687))
* **js:** follow import aliases, renamed and default exports, and required files ([d33887b](https://github.com/rtCamp/saguri/commit/d33887b8a191e8a45662f2ed43a29a4359b4fb25))
* **js:** follow import aliases, renamed and default exports, and required files ([bc61a01](https://github.com/rtCamp/saguri/commit/bc61a019db8acc5a1c89d8aee7e7bea6f403d783))
* **js:** link calls to the function the code names ([47e2b60](https://github.com/rtCamp/saguri/commit/47e2b60652173f55c034d9d43eb3f336b63d8628))
* **js:** link calls to the function the code names ([fb63a08](https://github.com/rtCamp/saguri/commit/fb63a08b96eecec76060bcc2bdad87d27037d2c9))
* keep .saguri out of git and local paths out of the index ([99035e0](https://github.com/rtCamp/saguri/commit/99035e052581667d34db5a474c60449a06f7c874))
* keep .saguri out of git and local paths out of the index ([bae1349](https://github.com/rtCamp/saguri/commit/bae1349ec9338d418623fef34f1fa489551c45c1))
* keep the index right after an update, an upgrade or a stopped run ([8a33273](https://github.com/rtCamp/saguri/commit/8a332737f7f1528745d87ebf0ce8e1978c2a205a))
* keep the index right after an update, an upgrade or a stopped run ([e491b95](https://github.com/rtCamp/saguri/commit/e491b95c0718c5135a637151c9ab84fb55c15337))
* make doc comment and query patterns run in linear time ([87d4ca2](https://github.com/rtCamp/saguri/commit/87d4ca2fdbd040c5bb03d19d8bd6dc9b0bbd1181))
* **php:** find methods through parents, traits and overriding classes ([314e26e](https://github.com/rtCamp/saguri/commit/314e26eae90e19b1c0e404d136d1c987d121b052))
* **php:** find methods through parents, traits and overriding classes ([3125ae0](https://github.com/rtCamp/saguri/commit/3125ae0616faea2bf436c7228080cc4f47452320))
* **php:** follow get_instance() to the class constructor ([5d3ac5f](https://github.com/rtCamp/saguri/commit/5d3ac5f1528a1f8ebee913cd1c0fd75043582f7f))
* **php:** follow get_instance() to the class constructor ([84370df](https://github.com/rtCamp/saguri/commit/84370df884ad02f9a1359d5d8b0e01ed78da8fe2))
* **php:** follow methods on properties, parameters and chained calls ([a81034c](https://github.com/rtCamp/saguri/commit/a81034c99fc7562f3b3717f76d931d96b17aa47e))
* **php:** follow methods on properties, parameters and chained calls ([180d507](https://github.com/rtCamp/saguri/commit/180d50744206ad6de1c8e36536cee196042cb8f8))
* **php:** match names by namespace and in any letter case ([3c1e8d1](https://github.com/rtCamp/saguri/commit/3c1e8d1a92cda4a86016d641154959f424c5251e))
* **php:** match names by namespace and in any letter case ([600f66c](https://github.com/rtCamp/saguri/commit/600f66c7dae8ab63e300f0d5dc58b692c14658da))
* **php:** show where a method or class is named without being called ([0d11532](https://github.com/rtCamp/saguri/commit/0d115324aef7d37dcf25680c493981a9110712c3))
* **php:** show where a method or class is named without being called ([7f12b56](https://github.com/rtCamp/saguri/commit/7f12b56f0cee629a3c4baff0c6ed32597d6a5c80))
* **python:** follow calls through imported modules, super() and local functions ([4861dad](https://github.com/rtCamp/saguri/commit/4861dad480f38b4463931621e249e2c6c9bfcc49))
* **python:** follow calls through imported modules, super() and local functions ([ffcf0f3](https://github.com/rtCamp/saguri/commit/ffcf0f39028620c70117f5604b5e5acd465c3075))
* **resolve:** stop guessing where the code gives no evidence ([bf6a6ec](https://github.com/rtCamp/saguri/commit/bf6a6ecf7d14fb78ed1612135882123aa1b7a9e5))
* **resolve:** stop guessing where the code gives no evidence ([91bca99](https://github.com/rtCamp/saguri/commit/91bca99875e0394bf3e3185d87e53f99921848cc))
* **wordpress:** keep names a plugin's own method passes on to WordPress ([1d3723e](https://github.com/rtCamp/saguri/commit/1d3723e7cc6e1fd42f0afcf998d4247ee9643049))
* **wordpress:** keep names a plugin's own method passes on to WordPress ([471ae86](https://github.com/rtCamp/saguri/commit/471ae86d625ba68fe4db43bdda9f88ea63e1f10d))
* **wordpress:** know the class of WordPress globals and hook handlers ([e0b05b7](https://github.com/rtCamp/saguri/commit/e0b05b73caf8e719db30122c296b47180774f70f))
* **wordpress:** know the class of WordPress globals and hook handlers ([353180f](https://github.com/rtCamp/saguri/commit/353180f3fd64743c3a61b59f4ea0bdf3d755aca2))
* **wordpress:** match REST requests to callbacks by HTTP method ([86eeb2b](https://github.com/rtCamp/saguri/commit/86eeb2b56788e0f0dc40c17f10cbbf6b5e6068b0))
* **wordpress:** match REST requests to callbacks by HTTP method ([01cab88](https://github.com/rtCamp/saguri/commit/01cab887bae602a346dd106d13aaa3a4620ea374))
* **wordpress:** name only real tables, templates and settings ([66b25be](https://github.com/rtCamp/saguri/commit/66b25be23c206883de0eb21008d0417c99747b82))
* **wordpress:** name only real tables, templates and settings ([1b7c414](https://github.com/rtCamp/saguri/commit/1b7c4146bd5697eea22f1373aa09427a39972809))
* **wordpress:** read `$wpdb` tables from the SQL statement ([1083df5](https://github.com/rtCamp/saguri/commit/1083df57886ddb9e6ed4d326b34de5ed646a1a1e))
* **wordpress:** read `$wpdb` tables from the SQL statement ([feed1c0](https://github.com/rtCamp/saguri/commit/feed1c062d131438da9e47f6065141ffd7e35019))


### Changed

* **frappe:** look up a DocType's lifecycle methods without scanning every symbol ([d322f5a](https://github.com/rtCamp/saguri/commit/d322f5ac12692b6d72fdbb11f69c8f4554480f9a))
* **frappe:** look up a DocType's lifecycle methods without scanning every symbol ([53139c9](https://github.com/rtCamp/saguri/commit/53139c910cfb6c45499b5a5a85eb149c074bd8a0))

## 1.0.0 - 2026-12-16

The first public release. Earlier 0.x versions were internal builds.

### Changed

- **Saguri is public.** The repository moved to [rtCamp/saguri](https://github.com/rtCamp/saguri), and the package is published to the public npm registry: `npm install -g @rtcamp/saguri` needs no GitHub token or registry setup.
- Releases are cut by release-please from Conventional Commit subjects. They are published to npm with trusted publishing and provenance, and each GitHub release carries a prebuilt archive.
- The documentation is reorganised into task pages: [Getting started](docs/getting-started.md), [Commands](docs/commands.md), [Coding agents](docs/agents.md), [WordPress and Frappe](docs/wordpress-and-frappe.md), [Configuration](docs/configuration.md), [How Saguri works](docs/how-saguri-works.md) and [Benchmarks](docs/comparison.md), with contributor internals in [ARCHITECTURE.md](ARCHITECTURE.md). The site is published at [opensource.rtcamp.com/saguri](https://opensource.rtcamp.com/saguri/).
- Built and type-checked with TypeScript 7.

### Added

- `CONTRIBUTING.md`, `SECURITY.md` with private vulnerability reporting, and issue forms.

### Removed

- The `sgr consumer` commands (`export`, `ack`, `grep`) and `sgr flow --export`, which served an internal integration. Indexes built by 0.2.x still open; the table those commands used is kept but unused.

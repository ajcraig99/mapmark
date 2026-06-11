import { App, Notice, PluginSettingTab, Setting } from "obsidian";
import type MapMarkPlugin from "./main";
import { isDuplicateProviderId, makeCustomProvider, populateProviderSelect } from "./tileProviders";
import type { CustomProvider, GeocoderProvider, MapMarkSettings, SidecarLocation } from "./types";

export class MapMarkSettingTab extends PluginSettingTab {
	plugin: MapMarkPlugin;

	constructor(app: App, plugin: MapMarkPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();

		new Setting(containerEl)
			.setName("Default tile provider")
			.setDesc("Used when a code block does not specify a provider and the sidecar has no saved view.")
			.addDropdown((dd) => {
				populateProviderSelect(dd.selectEl, this.plugin.settings, this.plugin.settings.defaultProvider);
				dd.onChange(async (v) => {
					this.plugin.settings.defaultProvider = v;
					await this.plugin.saveSettings();
				});
			});

		new Setting(containerEl)
			.setName("Default zoom")
			.setDesc("Initial zoom level when no view is saved.")
			.addText((t) => {
				t.setValue(String(this.plugin.settings.defaultZoom));
				t.onChange(async (v) => {
					const n = Number(v);
					if (Number.isFinite(n)) {
						// Clamp to Leaflet's usable zoom range so a stray value can't
						// drop the map to an unusable level.
						this.plugin.settings.defaultZoom = Math.max(0, Math.min(22, Math.round(n)));
						await this.plugin.saveSettings();
					}
				});
			});

		new Setting(containerEl)
			.setName("Default map height (px)")
			.addText((t) => {
				t.setValue(String(this.plugin.settings.defaultHeight));
				t.onChange(async (v) => {
					const n = Number(v);
					if (Number.isFinite(n) && n > 0) {
						this.plugin.settings.defaultHeight = n;
						await this.plugin.saveSettings();
					}
				});
			});

		new Setting(containerEl)
			.setName("Sidecar location")
			.setDesc("Where sidecar JSON files are stored when source: contains only a filename (no folder).")
			.addDropdown((dd) => {
				dd.addOption("next-to-note", "Beside the note");
				dd.addOption("custom", "Custom folder");
				dd.addOption("attachment", "Use Obsidian attachment folder");
				dd.setValue(this.plugin.settings.sidecarLocation);
				dd.onChange(async (v) => {
					this.plugin.settings.sidecarLocation = v as SidecarLocation;
					await this.plugin.saveSettings();
					this.display();
				});
			});

		if (this.plugin.settings.sidecarLocation === "custom") {
			new Setting(containerEl)
				.setName("Sidecar folder")
				.setDesc("Vault-relative folder for sidecar JSON files (e.g. \"maps\"). Created on first save.")
				.addText((t) => {
					t.setValue(this.plugin.settings.sidecarFolder);
					t.setPlaceholder("maps");
					t.onChange(async (v) => {
						this.plugin.settings.sidecarFolder = v.trim();
						await this.plugin.saveSettings();
					});
				});
		}

		new Setting(containerEl)
			.setName("Snapshot location")
			.setDesc("Where snapshot PNGs are saved when you capture one.")
			.addDropdown((dd) => {
				dd.addOption("next-to-map", "Beside the map source file");
				dd.addOption("custom", "Custom folder");
				dd.addOption("attachment", "Use Obsidian attachment folder");
				dd.setValue(this.plugin.settings.snapshotLocation);
				dd.onChange(async (v) => {
					this.plugin.settings.snapshotLocation = v as MapMarkSettings["snapshotLocation"];
					await this.plugin.saveSettings();
					this.display();
				});
			});

		if (this.plugin.settings.snapshotLocation === "custom") {
			new Setting(containerEl)
				.setName("Snapshot folder")
				.setDesc("Vault-relative folder for snapshot PNGs (e.g. \"maps/snapshots\"). Created on first capture.")
				.addText((t) => {
					t.setValue(this.plugin.settings.snapshotFolder);
					t.setPlaceholder("maps/snapshots");
					t.onChange(async (v) => {
						this.plugin.settings.snapshotFolder = v.trim();
						await this.plugin.saveSettings();
					});
				});
		}

		new Setting(containerEl).setName("Address search").setHeading();

		new Setting(containerEl)
			.setName("Geocoder")
			.setDesc(
				"Service used by the address-search button. Nominatim is free with no key but has thin business-name coverage; Mapbox finds most businesses but requires an API key.",
			)
			.addDropdown((dd) => {
				dd.addOption("nominatim", "Nominatim (OpenStreetMap, free)");
				dd.addOption("mapbox", "Mapbox (requires API key)");
				dd.setValue(this.plugin.settings.geocoder);
				dd.onChange(async (v) => {
					this.plugin.settings.geocoder = v as GeocoderProvider;
					await this.plugin.saveSettings();
					this.display();
				});
			});

		if (this.plugin.settings.geocoder === "mapbox") {
			const mapboxSetting = new Setting(containerEl)
				.setName("Mapbox API key")
				.setDesc("Used for forward geocoding only.")
				.addText((t) => {
					t.setValue(this.plugin.settings.mapboxApiKey);
					t.setPlaceholder("pk.eyJ...");
					t.onChange(async (v) => {
						this.plugin.settings.mapboxApiKey = v.trim();
						await this.plugin.saveSettings();
					});
				});
			const link = mapboxSetting.descEl.createEl("a", {
				text: " Get a free key at mapbox.com",
				href: "https://account.mapbox.com/access-tokens/",
			});
			link.setAttr("target", "_blank");
		}

		const linzSetting = new Setting(containerEl)
			.setName("LINZ API key")
			.setDesc("Required for the LINZ Aerial provider.")
			.addText((t) => {
				t.setValue(this.plugin.settings.linzApiKey);
				t.setPlaceholder("c01...");
				t.onChange(async (v) => {
					this.plugin.settings.linzApiKey = v.trim();
					await this.plugin.saveSettings();
				});
			});
		const linkEl = linzSetting.descEl.createEl("a", {
			text: " Get a free key from basemaps.linz.govt.nz",
			href: "https://basemaps.linz.govt.nz",
		});
		linkEl.setAttr("target", "_blank");

		new Setting(containerEl).setName("Custom providers").setHeading();
		const list = containerEl.createDiv({ cls: "mapmark-custom-providers" });
		for (const provider of this.plugin.settings.customProviders) {
			this.renderCustomProvider(list, provider);
		}
		new Setting(containerEl).addButton((b) => {
			b.setButtonText("Add custom provider");
			b.onClick(async () => {
				this.plugin.settings.customProviders.push(makeCustomProvider());
				await this.plugin.saveSettings();
				this.display();
			});
		});
	}

	private renderCustomProvider(parent: HTMLElement, provider: CustomProvider) {
		const wrap = parent.createDiv({ cls: "mapmark-custom-provider" });
		new Setting(wrap)
			.setName("ID")
			.setDesc("Must be unique. A built-in provider's id resolves first, so a clashing custom id is unreachable.")
			.addText((t) => {
				t.setValue(provider.id);
				t.onChange(async (v) => {
					provider.id = v.trim();
					if (provider.id && isDuplicateProviderId(provider.id, this.plugin.settings, provider)) {
						new Notice(`MapMark: provider id "${provider.id}" is already in use — this provider will be unreachable until you change it.`);
					}
					await this.plugin.saveSettings();
				});
			});
		new Setting(wrap)
			.setName("Name")
			.addText((t) => {
				t.setValue(provider.name);
				t.onChange(async (v) => {
					provider.name = v;
					await this.plugin.saveSettings();
				});
			});
		new Setting(wrap)
			.setName("Type")
			.setDesc("XYZ for tile templates, WMS for OGC WMS endpoints.")
			.addDropdown((dd) => {
				dd.addOption("xyz", "XYZ tiles");
				dd.addOption("wms", "WMS");
				dd.setValue(provider.type ?? "xyz");
				dd.onChange(async (v) => {
					provider.type = v === "wms" ? "wms" : "xyz";
					await this.plugin.saveSettings();
				});
			});
		new Setting(wrap)
			.setName("URL template")
			.setDesc("XYZ: use {z}/{x}/{y}. WMS: bare GetMap endpoint, no query string. {api_key} is substituted if needed.")
			.addText((t) => {
				t.setValue(provider.url);
				t.onChange(async (v) => {
					provider.url = v.trim();
					await this.plugin.saveSettings();
				});
			});
		new Setting(wrap)
			.setName("WMS layers")
			.setDesc("WMS only: comma-separated layer names (e.g. \"0\" or \"image,boundary\").")
			.addText((t) => {
				t.setValue(provider.layers ?? "");
				t.onChange(async (v) => {
					provider.layers = v.trim() || undefined;
					await this.plugin.saveSettings();
				});
			});
		new Setting(wrap)
			.setName("WMS format")
			.setDesc("WMS only: image MIME (default image/png).")
			.addText((t) => {
				t.setValue(provider.format ?? "");
				t.setPlaceholder("image/png");
				t.onChange(async (v) => {
					provider.format = v.trim() || undefined;
					await this.plugin.saveSettings();
				});
			});
		new Setting(wrap)
			.setName("Attribution")
			.addText((t) => {
				t.setValue(provider.attribution ?? "");
				t.onChange(async (v) => {
					provider.attribution = v;
					await this.plugin.saveSettings();
				});
			});
		new Setting(wrap)
			.setName("Max zoom")
			.addText((t) => {
				t.setValue(String(provider.maxZoom ?? 19));
				t.onChange(async (v) => {
					const n = Number(v);
					if (Number.isFinite(n)) {
						provider.maxZoom = n;
						await this.plugin.saveSettings();
					}
				});
			});
		new Setting(wrap)
			.setName("API key")
			.addText((t) => {
				t.setValue(provider.apiKey ?? "");
				t.onChange(async (v) => {
					provider.apiKey = v;
					await this.plugin.saveSettings();
				});
			});
		new Setting(wrap).addButton((b) => {
			b.setButtonText("Remove").setWarning();
			b.onClick(async () => {
				this.plugin.settings.customProviders = this.plugin.settings.customProviders.filter((p) => p !== provider);
				await this.plugin.saveSettings();
				this.display();
			});
		});
	}
}

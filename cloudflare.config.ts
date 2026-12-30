import { bindings, defineConfig, triggers } from "cf/config";

export default defineConfig({
	worker: {
		name: "kit-and-bard-checkin",
		compatibilityDate: "2026-10-01",
		entrypoint: "src/worker.ts",
		domains: ["checkin.kitandbard.com"],
		workersDev: false,
		observability: {
			enabled: false,
		},
		triggers: [
			triggers.scheduled({
				schedule: "17 * * * *",
			}),
		],
		env: {
			CHECKIN_DB: bindings.d1({
				name: "kit-and-bard-checkin",
			}),
			ADMISSION: bindings.rateLimit({
				namespace: "21701",
				simple: {
					limit: 120,
					period: 60,
				},
			}),
		},
	},
});

# Reconstructed React app

Run `npm install` and `npm start` to preview the included build on loopback. After edits, run `npm run build` and refresh. Use `PORT` to change the default port (4173). Serve from the origin root.

- `src/pages.ts` maps captured routes and viewport profiles to page components. The nearest viewport supplies the markup. CSS media queries still apply at every width.
- `src/components/` contains editable JSX. Shared components affect all their callers. `src/controls.tsx` manages linked disclosures, tabs, hover panels and dialogs.
- `src/embedded.tsx` mounts the `ShadowContent` and `FrameContent` components into their own roots. The preview serves blank, script-disabled frames for paths in `public/frames.json` on iframe requests. Keep this routing when changing servers. The parent supplies frame content through React portals.
- `src/motion.ts` plays available Web Animations API records from `src/pages.ts` and respects reduced motion. Edit the keyframes there or remove a record to disable it.
- `src/styles/` holds captured CSS, custom properties, and a reference palette in `tokens.json`. Edit the CSS to change the rendered design. Local images and fonts are in `public/assets/`.
- `src/mocks/data.json` holds any opt-in text bindings inferred from matching API strings. Review the matches before relying on them.
- `reconstruction.json` lists variants and resource warnings. When present, `verification/results.json` compares the original generated build with the capture.

This is a local frontend prototype. Forms do not submit. Original scripts, arbitrary application logic, inaccessible frames, closed shadow trees and backend services are omitted. Review content, assets, licensing and any personal data before sharing. Keep the preview server's content security policy if hosting elsewhere.

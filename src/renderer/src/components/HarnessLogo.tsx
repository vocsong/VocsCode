/** Official brand logos for every harness, replacing colored text bubbles across the UI. */
import { useId } from 'react';
import type { HarnessId, PiRuntime } from '@shared/types';

/** Official Anthropic Claude sunburst path (`viewBox="0 0 24 24"`). */
const CLAUDE_PATH =
  'm4.7144 15.9555 4.7174-2.6471.079-.2307-.079-.1275h-.2307l-.7893-.0486-2.6956-.0729-2.3375-.0971-2.2646-.1214-.5707-.1215-.5343-.7042.0546-.3522.4797-.3218.686.0608 1.5179.1032 2.2767.1578 1.6514.0972 2.4468.255h.3886l.0546-.1579-.1336-.0971-.1032-.0972L6.973 9.8356l-2.55-1.6879-1.3356-.9714-.7225-.4918-.3643-.4614-.1578-1.0078.6557-.7225.8803.0607.2246.0607.8925.686 1.9064 1.4754 2.4893 1.8336.3643.3035.1457-.1032.0182-.0728-.164-.2733-1.3539-2.4467-1.445-2.4893-.6435-1.032-.17-.6194c-.0607-.255-.1032-.4674-.1032-.7285L6.287.1335 6.6997 0l.9957.1336.419.3642.6192 1.4147 1.0018 2.2282 1.5543 3.0296.4553.8985.2429.8318.091.255h.1579v-.1457l.1275-1.706.2368-2.0947.2307-2.6957.0789-.7589.3764-.9107.7468-.4918.5828.2793.4797.686-.0668.4433-.2853 1.8517-.5586 2.9021-.3643 1.9429h.2125l.2429-.2429.9835-1.3053 1.6514-2.0643.7286-.8196.85-.9046.5464-.4311h1.0321l.759 1.1293-.34 1.1657-1.0625 1.3478-.8804 1.1414-1.2628 1.7-.7893 1.36.0729.1093.1882-.0183 2.8535-.607 1.5421-.2794 1.8396-.3157.8318.3886.091.3946-.3278.8075-1.967.4857-2.3072.4614-3.4364.8136-.0425.0304.0486.0607 1.5482.1457.6618.0364h1.621l3.0175.2247.7892.522.4736.6376-.079.4857-1.2142.6193-1.6393-.3886-3.825-.9107-1.3113-.3279h-.1822v.1093l1.0929 1.0686 2.0035 1.8092 2.5075 2.3314.1275.5768-.3218.4554-.34-.0486-2.2039-1.6575-.85-.7468-1.9246-1.621h-.1275v.17l.4432.6496 2.3436 3.5214.1214 1.0807-.17.3521-.6071.2125-.6679-.1214-1.3721-1.9246L14.38 17.959l-1.1414-1.9428-.1397.079-.674 7.2552-.3156.3703-.7286.2793-.6071-.4614-.3218-.7468.3218-1.4753.3886-1.9246.3157-1.53.2853-1.9004.17-.6314-.0121-.0425-.1397.0182-1.4328 1.9672-2.1796 2.9446-1.7243 1.8456-.4128.164-.7164-.3704.0667-.6618.4008-.5889 2.386-3.0357 1.4389-1.882.929-1.0868-.0062-.1579h-.0546l-6.3385 4.1164-1.1293.1457-.4857-.4554.0608-.7467.2307-.2429 1.9064-1.3114Z';

/** Official OpenAI Codex mark with `>_` prompt cutout (`viewBox="0 0 24 24"`). */
const CODEX_PATH =
  'M8.086.457a6.105 6.105 0 013.046-.415c1.333.153 2.521.72 3.564 1.7a.117.117 0 00.107.029c1.408-.346 2.762-.224 4.061.366l.063.03.154.076c1.357.703 2.33 1.77 2.918 3.198.278.679.418 1.388.421 2.126a5.655 5.655 0 01-.18 1.631.167.167 0 00.04.155 5.982 5.982 0 011.578 2.891c.385 1.901-.01 3.615-1.183 5.14l-.182.22a6.063 6.063 0 01-2.934 1.851.162.162 0 00-.108.102c-.255.736-.511 1.364-.987 1.992-1.199 1.582-2.962 2.462-4.948 2.451-1.583-.008-2.986-.587-4.21-1.736a.145.145 0 00-.14-.032c-.518.167-1.04.191-1.604.185a5.924 5.924 0 01-2.595-.622 6.058 6.058 0 01-2.146-1.781c-.203-.269-.404-.522-.551-.821a7.74 7.74 0 01-.495-1.283 6.11 6.11 0 01-.017-3.064.166.166 0 00.008-.074.115.115 0 00-.037-.064 5.958 5.958 0 01-1.38-2.202 5.196 5.196 0 01-.333-1.589 6.915 6.915 0 01.188-2.132c.45-1.484 1.309-2.648 2.577-3.493.282-.188.55-.334.802-.438.286-.12.573-.22.861-.304a.129.129 0 00.087-.087A6.016 6.016 0 015.635 2.31C6.315 1.464 7.132.846 8.086.457zm-.804 7.85a.848.848 0 00-1.473.842l1.694 2.965-1.688 2.848a.849.849 0 001.46.864l1.94-3.272a.849.849 0 00.007-.854l-1.94-3.393zm5.446 6.24a.849.849 0 000 1.695h4.848a.849.849 0 000-1.696h-4.848z';

/** Official OpenAI blossom path (`viewBox="180.5 180.5 354.674 354.674"`), used for Codex Exec. */
const OPENAI_PATH =
  'M508.749 317.399c8.028-30.085.242-63.515-23.36-87.117-23.601-23.601-57.029-31.387-87.116-23.359-22.042-21.995-54.883-31.967-87.125-23.327-32.242 8.638-55.698 33.696-63.788 63.765-30.069 8.09-55.127 31.549-63.765 63.788-8.638 32.242 1.332 65.083 23.329 87.125-8.028 30.085-.241 63.515 23.36 87.117 23.601 23.601 57.029 31.388 87.117 23.359 22.041 21.995 54.885 31.967 87.124 23.329 32.242-8.638 55.698-33.695 63.788-63.764 30.07-8.091 55.127-31.549 63.765-63.789s-1.331-65.083-23.329-87.124zm-37.85-72.623c15.993 15.994 22.589 37.825 19.788 58.636l-75.11-43.366a10.23 10.23 0 0 0-10.232 0l-87.944 50.774v-33.294a6.59 6.59 0 0 1 3.275-5.689l66.968-38.663c26.534-14.821 60.702-10.951 83.257 11.602zm-113.062 66.368 40.438 23.347v46.694l-40.438 23.347-40.439-23.347v-46.694zm-93.061-41.451c.431-30.388 20.868-58.044 51.677-66.3 21.847-5.853 44.052-.649 60.674 12.18l-75.113 43.364a10.23 10.23 0 0 0-5.116 8.861v101.548l-28.833-16.647a6.59 6.59 0 0 1-3.289-5.682v-77.326zm-61.385 46.761c5.853-21.846 21.463-38.476 40.885-46.455v86.731c0 3.654 1.95 7.033 5.116 8.861l87.945 50.774-28.834 16.648a6.59 6.59 0 0 1-6.564.007l-66.968-38.663c-26.103-15.568-39.833-47.096-31.58-77.903M244.775 470.9c-15.994-15.994-22.589-37.825-19.789-58.636l75.11 43.366a10.24 10.24 0 0 0 10.232 0l87.945-50.774v33.293a6.59 6.59 0 0 1-3.276 5.69l-66.968 38.663c-26.534 14.82-60.702 10.95-83.257-11.602zm206.122-24.918c-.431 30.389-20.868 58.045-51.677 66.301-21.847 5.853-44.052.649-60.673-12.181l75.112-43.364a10.23 10.23 0 0 0 5.116-8.861V346.329l28.834 16.648a6.59 6.59 0 0 1 3.288 5.682v77.326zm61.385-46.761c-5.853 21.847-21.463 38.476-40.885 46.455v-86.73a10.23 10.23 0 0 0-5.116-8.861l-87.945-50.774 28.834-16.648a6.59 6.59 0 0 1 6.564-.008l66.968 38.663c26.103 15.569 39.834 47.097 31.58 77.903';

/** Official Cursor isometric cube path (`viewBox="0 0 466.73 532.09"`). */
const CURSOR_PATH =
  'M457.43 125.94 244.42 2.96a22.13 22.13 0 0 0-22.12 0L9.3 125.94C3.55 129.26 0 135.4 0 142.05v247.99c0 6.65 3.55 12.79 9.3 16.11l213.01 122.98a22.13 22.13 0 0 0 22.12 0l213.01-122.98c5.75-3.32 9.3-9.46 9.3-16.11V142.05c0-6.65-3.55-12.79-9.3-16.11zm-13.38 26.05L238.42 508.15c-1.39 2.4-5.06 1.42-5.06-1.36V273.58c0-4.66-2.49-8.97-6.53-11.31L24.87 145.67c-2.4-1.39-1.42-5.06 1.36-5.06h411.26c5.84 0 9.49 6.33 6.57 11.39h-.01Z';

/** Official Google Antigravity arch silhouette from antigravity.google/favicon.svg. */
const ANTIGRAVITY_PATH =
  'M89.6992 93.695C94.3659 97.195 101.366 94.8617 94.9492 88.445C75.6992 69.7783 79.7825 18.445 55.8659 18.445C31.9492 18.445 36.0325 69.7783 16.7825 88.445C9.78251 95.445 17.3658 97.195 22.0325 93.695C40.1159 81.445 38.9492 59.8617 55.8659 59.8617C72.7825 59.8617 71.6159 81.445 89.6992 93.695Z';

/** Official Agent Client Protocol monogram from agentclientprotocol.com (`viewBox="0 0 160 61"`). */
const ACP_PATH =
  'M130.75.385c5.428 0 10.297 2.81 13.011 7.511l14.214 24.618-.013-.005c2.599 4.504 2.707 9.932.28 14.513-2.618 4.944-7.862 8.015-13.679 8.015h-31.811c-.452 0-.873-.242-1.103-.637a1.268 1.268 0 0 1 0-1.274l3.919-6.78c.223-.394.65-.636 1.102-.636h28.288a5.622 5.622 0 0 0 4.925-2.849 5.615 5.615 0 0 0 0-5.69l-14.214-24.617a5.621 5.621 0 0 0-4.925-2.848 5.621 5.621 0 0 0-4.925 2.848l-14.214 24.618a6.267 6.267 0 0 0-.319.643.998.998 0 0 1-.069.14L101.724 54.4l-.823 1.313-2.529 4.39a1.27 1.27 0 0 1-1.103.636h-7.83c-.452 0-.873-.242-1.102-.637-.23-.394-.23-.879 0-1.274l2.188-3.791H66.803c-3.32 0-6.454-1.122-8.818-3.167a17.141 17.141 0 0 1-3.394-3.96 1.261 1.261 0 0 1-.091-.137L34.2 12.573a5.622 5.622 0 0 0-4.925-2.849 5.621 5.621 0 0 0-4.924 2.85L10.137 37.19a5.615 5.615 0 0 0 0 5.69 5.63 5.63 0 0 0 4.925 2.841h29.862a1.276 1.276 0 0 1 1.102 1.912l-3.912 6.778a1.27 1.27 0 0 1-1.102.638H14.495c-3.32 0-6.454-1.128-8.817-3.173-5.906-5.104-7.36-12.883-3.62-19.363L16.267 7.89C18.872 3.385 23.517.583 28.697.39c.184-.006.356-.006.534-.006 5.378 0 10.45 3.007 13.246 7.85l12.986 22.372L68.58 7.891C71.186 3.385 75.83.582 81.01.39c.185-.006.358-.006.536-.006 4.453 0 8.71 2.039 11.672 5.588.337.407.388.98.127 1.446l-3.765 6.6a1.268 1.268 0 0 1-2.205.006l-.847-1.465a5.623 5.623 0 0 0-4.926-2.848 5.622 5.622 0 0 0-4.924 2.848L62.464 37.18a5.614 5.614 0 0 0 0 5.689 5.628 5.628 0 0 0 4.925 2.842H95.91L117.76 7.87c2.714-4.683 7.575-7.486 12.99-7.486Z';

export function HarnessLogo({ harness, piRuntime }: { harness: string; piRuntime?: PiRuntime }) {
  const uid = useId();
  const id = harness as HarnessId;
  switch (id) {
    case 'claude':
      return (
        <svg className="harness-logo" data-logo="claude" viewBox="0 0 24 24" aria-hidden="true">
          <path fill="#D97757" d={CLAUDE_PATH} />
        </svg>
      );
    case 'codex':
      return (
        <svg className="harness-logo" data-logo="codex" viewBox="0 0 24 24" aria-hidden="true">
          <path fill="currentColor" fillRule="evenodd" clipRule="evenodd" d={CODEX_PATH} />
        </svg>
      );
    case 'codex-exec':
      return (
        <svg className="harness-logo" data-logo="codex-exec" viewBox="180.5 180.5 354.674 354.674" aria-hidden="true">
          <path fill="#10A37F" d={OPENAI_PATH} />
        </svg>
      );
    case 'cursor':
      return (
        <svg className="harness-logo" data-logo="cursor" viewBox="0 0 466.73 532.09" aria-hidden="true">
          <path fill="currentColor" d={CURSOR_PATH} />
        </svg>
      );
    case 'pi': {
      const sdk = piRuntime === 'sdk';
      return (
        <svg className="harness-logo" data-logo={sdk ? 'pi-sdk' : 'pi'} viewBox="0 0 560 560" aria-hidden="true">
          <path fill="currentColor" d="M420 280H280V140H0V0H420V280Z" />
          <path fill="currentColor" d="M560 560H420V280H560V560Z" />
          <path fill="currentColor" d="M140 560H0V140H140V280H280V420H140V560Z" />
          {sdk && <circle cx="490" cy="95" r="70" fill="#8b5cf6" />}
        </svg>
      );
    }
    case 'freehand':
      return (
        <svg className="harness-logo" data-logo="freehand" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M3 17C5 7 11 2 12 5c1 3-6 15-7 14s8-11 9-8-5 10 0 6l4-4 1 3 2-1" />
        </svg>
      );
    case 'vocs-harness':
      return (
        <svg className="harness-logo" data-logo="vocs-harness" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
          <path d="M2.5 6 7 18 11.5 6M15 4v14M15 12.5c1.2-2.4 6-2.6 6 1.3V18" />
        </svg>
      );
    case 'antigravity': {
      const clipId = `${uid}-ag-clip`;
      const greenId = `${uid}-ag-green`;
      const yellowId = `${uid}-ag-yellow`;
      const redId = `${uid}-ag-red`;
      return (
        <svg className="harness-logo" data-logo="antigravity" viewBox="8 12 96 90" aria-hidden="true">
          <defs>
            <clipPath id={clipId}>
              <path d={ANTIGRAVITY_PATH} />
            </clipPath>
            <radialGradient id={greenId} cx="20%" cy="76%" r="54%">
              <stop offset="0%" stopColor="#00B95C" />
              <stop offset="65%" stopColor="#00B95C" stopOpacity="0.85" />
              <stop offset="100%" stopColor="#00B95C" stopOpacity="0" />
            </radialGradient>
            <radialGradient id={yellowId} cx="38%" cy="22%" r="48%">
              <stop offset="0%" stopColor="#FFE432" />
              <stop offset="55%" stopColor="#FBBC04" stopOpacity="0.92" />
              <stop offset="100%" stopColor="#FBBC04" stopOpacity="0" />
            </radialGradient>
            <radialGradient id={redId} cx="78%" cy="26%" r="46%">
              <stop offset="0%" stopColor="#FC413D" />
              <stop offset="60%" stopColor="#FC413D" stopOpacity="0.88" />
              <stop offset="100%" stopColor="#FC413D" stopOpacity="0" />
            </radialGradient>
          </defs>
          <g clipPath={`url(#${clipId})`}>
            <rect x="8" y="12" width="96" height="90" fill="#3186FF" />
            <rect x="8" y="12" width="96" height="90" fill={`url(#${greenId})`} />
            <rect x="8" y="12" width="96" height="90" fill={`url(#${yellowId})`} />
            <rect x="8" y="12" width="96" height="90" fill={`url(#${redId})`} />
          </g>
        </svg>
      );
    }
    case 'acp':
      return (
        <svg className="harness-logo" data-logo="acp" viewBox="0 0 160 61" aria-hidden="true">
          <path fill="currentColor" d={ACP_PATH} />
        </svg>
      );
    case 'native': {
      const bgId = `${uid}-vc-bg`;
      const markId = `${uid}-vc-mark`;
      return (
        <svg className="harness-logo" data-logo="native" viewBox="0 0 24 24" aria-hidden="true">
          <defs>
            <linearGradient id={bgId} x1="2" y1="2" x2="22" y2="22" gradientUnits="userSpaceOnUse">
              <stop stopColor="#272052" />
              <stop offset="0.5" stopColor="#171b3a" />
              <stop offset="1" stopColor="#0c1425" />
            </linearGradient>
            <linearGradient id={markId} x1="6.4" y1="6.8" x2="17.6" y2="17.2" gradientUnits="userSpaceOnUse">
              <stop stopColor="#a89bff" />
              <stop offset="0.52" stopColor="#7fbcff" />
              <stop offset="1" stopColor="#53e0d0" />
            </linearGradient>
          </defs>
          <rect x="1" y="1" width="22" height="22" rx="5.5" fill={`url(#${bgId})`} stroke="#a89bff" strokeOpacity="0.28" strokeWidth="0.8" />
          <path d="M6.4 7L12 17L17.6 7" fill="none" stroke={`url(#${markId})`} strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round" />
          <path d="M9.2 19.2h5.6" fill="none" stroke="#eef1ff" strokeWidth="1.5" strokeLinecap="round" />
        </svg>
      );
    }
    default:
      // Only an id this build doesn't know; a harness without a logo is a type error.
      id satisfies never;
      return (
        <svg className="harness-logo" data-logo="unknown" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M4 17l6-5-6-5M12 19h8" />
        </svg>
      );
  }
}

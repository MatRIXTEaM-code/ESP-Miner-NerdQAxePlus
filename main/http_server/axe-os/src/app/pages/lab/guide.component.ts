import { Component } from '@angular/core';

interface Row { sign: string; cause: string; action: string; }

/** Plain-language care guide. Static text: nothing here talks to the miner. */
@Component({
  selector: 'app-guide',
  template: `
  <div class="guide">
    <p class="g-intro">A miner is a small computer that runs flat out all day. A few minutes of care now and then keeps it cool, quiet and efficient. Everything here is a guide: your room, your power supply and your board are your own, so trust your own readings.</p>
    <nav class="g-toc" aria-label="Guide sections">
      <a href="#/pages/guide" (click)="go('g1', $event)">First week</a>
      <a href="#/pages/guide" (click)="go('g2', $event)">Routine</a>
      <a href="#/pages/guide" (click)="go('g3', $event)">What is normal</a>
      <a href="#/pages/guide" (click)="go('g4', $event)">Placing and power</a>
      <a href="#/pages/guide" (click)="go('g5', $event)">Updating</a>
      <a href="#/pages/guide" (click)="go('g6', $event)">Thermal paste</a>
      <a href="#/pages/guide" (click)="go('g7', $event)">Tuning</a>
      <a href="#/pages/guide" (click)="go('g8', $event)">If something looks wrong</a>
      <a href="#/pages/guide" (click)="go('g9', $event)">Safety and security</a>
    </nav>

    <section id="g1" class="g-card"><h2>1. The first week</h2>
      <ol>
        <li>In Settings, enter your pool and a backup pool, and check the timezone.</li>
        <li>Press <b>Download backup</b> in Settings and keep the file somewhere safe. Passwords are not in it, so note those yourself.</li>
        <li>Leave the miner on its default settings for a full day and look at the dashboard a few times. This is your baseline: write down hashrate, J/TH and ASIC temperature.</li>
        <li>Only then open the Efficiency Lab and tune. Change one thing at a time.</li>
      </ol>
    </section>

    <section id="g2" class="g-card"><h2>2. A simple routine</h2>
      <div class="g-grid">
        <div><h3>Weekly, 2 minutes</h3><ul>
          <li>Glance at the dashboard: is the HEALTH tag green, and does hashrate sit close to the expected value?</li>
          <li>Check temperatures, rejected shares and the chip error note.</li>
          <li>Make sure no top-bar warning chip is showing.</li></ul></div>
        <div><h3>Monthly, 10 minutes</h3><ul>
          <li>Clean dust from heatsink, fans and vents.</li>
          <li>Check the fans spin freely and the vents are clear.</li>
          <li>Download a fresh settings backup.</li></ul></div>
        <div><h3>Every few months</h3><ul>
          <li>Look for a new firmware release.</li>
          <li>Inspect the power supply, plug and cable.</li>
          <li>Check the thermal paste once a year, sooner if temperatures creep up.</li></ul></div>
      </div>
      <p>The <a href="#/pages/lab">Efficiency Lab</a> has a maintenance schedule that remembers the dates and shows a chip in the top bar when a job is overdue.</p>
    </section>

    <section id="g3" class="g-card"><h2>3. What is normal</h2>
      <p>These are typical readings for this kind of board. Compare with your own baseline from week one.</p>
      <table class="g-t"><thead><tr><th>Reading</th><th>Usually fine</th><th>Look closer when</th></tr></thead><tbody>
        <tr><td>Efficiency</td><td>about 15 to 17 J/TH</td><td>it rises 4% or more over weeks at the same settings</td></tr>
        <tr><td>Rejected shares</td><td>under about 1%</td><td>steadily above 1%: settings too aggressive, or a poor connection</td></tr>
        <tr><td>ASIC temperature</td><td>well below the limit shown on the thermal ring</td><td>5 °C or more above your baseline at the same settings</td></tr>
        <tr><td>Chip hardware errors</td><td>all chips similar and low</td><td>one chip clearly worse than the rest (heatsink seating or paste)</td></tr>
        <tr><td>Input voltage</td><td>12 V, steady</td><td>below 11.6 V (weak supply or thin cable)</td></tr>
        <tr><td>Hashrate</td><td>the 1-minute value stays within about 3% of the 1-hour average</td><td>big swings: heat, power or Wi-Fi</td></tr>
      </tbody></table>
    </section>

    <section id="g4" class="g-card"><h2>4. Placing and powering the miner</h2>
      <ul>
        <li>Keep it in a cool, dry, ventilated room, ideally 18 to 24 °C, away from carpets, curtains and sunlight.</li>
        <li>Leave at least a hand's width of free space around the air intake and outlet. Do not stack things on top.</li>
        <li>Use a good quality 12 V supply rated above what the miner draws, with a short, thick cable. A warm plug or connector is a warning sign.</li>
        <li>A surge protector or small UPS is cheap protection.</li>
        <li>Wi-Fi: a signal around -70 dBm or better is comfortable. If it drops out, move the miner or the router, or use the backup network in Settings.</li>
      </ul>
    </section>

    <section id="g5" class="g-card"><h2>5. Updating the firmware safely</h2>
      <ol>
        <li>Download a settings backup first.</li>
        <li>Always flash the firmware file and the <code>www.bin</code> web UI file from the <b>same release</b>. The web UI warns on every page if they differ.</li>
        <li>Wait for the miner to restart, then check the version on the System page.</li>
        <li>Watch hashrate and temperatures for the first hour, and ideally a day, before updating a second miner.</li>
        <li>If something is wrong, flash the previous release and restore your backup.</li>
      </ol>
    </section>

    <section id="g6" class="g-card"><h2>6. Thermal paste</h2>
      <p><b>When:</b> factory paste can dry out or pump out after many months of heating and cooling. Suspect it when the ASIC runs 5 °C or more hotter than your baseline at the same settings, or one chip is clearly worse than the others. Otherwise check once a year.</p>
      <p><b>Which:</b> a non-conductive, non-curing paste. Arctic MX-6 and Noctua NT-H2 are commonly named as non-conductive. Thermal Grizzly Kryonaut is also widely used. Some makers use a phase-change pad (PTM7950) for longer life. <b>Avoid liquid metal and electrically conductive pastes</b>: a spill can short the board.</p>
      <p><b>How:</b></p>
      <ol>
        <li>Power off, unplug and wait a minute. Take a photo of how it is assembled.</li>
        <li>Remove the heatsink gently. If it is stuck on, warm it a little and use a plastic tool.</li>
        <li>Clean both surfaces with 90% or stronger isopropyl alcohol until bright.</li>
        <li>Put a grain-of-rice dot on each chip. Do not spread it; the heatsink pressure does that. Too much paste squeezes out onto the board.</li>
        <li>Refit straight down and tighten evenly in a cross pattern. Do not over-tighten, as that can damage solder joints.</li>
        <li>Run the miner and compare temperatures and chip errors with your baseline.</li>
      </ol>
    </section>

    <section id="g7" class="g-card"><h2>7. Tuning without regrets</h2>
      <ul>
        <li>Change one thing at a time, and give it at least an hour before judging.</li>
        <li>Lower voltage at the same frequency is the usual way to save power. Too low shows up as rising chip errors, rejected shares or lost hashrate.</li>
        <li>Use the Efficiency Lab sweep instead of guessing. It measures each step and can restore your settings.</li>
        <li>Do not raise voltage to chase hashrate if temperatures are already high.</li>
        <li>Save a profile once you find a setting that works.</li>
      </ul>
    </section>

    <section id="g8" class="g-card"><h2>8. If something looks wrong</h2>
      <table class="g-t"><thead><tr><th>What you see</th><th>Likely cause</th><th>What to try</th></tr></thead><tbody>
        <tr *ngFor="let r of rows"><td>{{ r.sign }}</td><td>{{ r.cause }}</td><td>{{ r.action }}</td></tr>
      </tbody></table>
      <p>On the System page, <b>Diagnostics report</b> makes a report with secrets removed. It is the best thing to attach when you ask for help.</p>
    </section>

    <section id="g9" class="g-card"><h2>9. Safety and security</h2>
      <ul>
        <li>Always unplug before opening or cleaning. Hold fan blades still while using compressed air.</li>
        <li>The heatsink and the board can be hot after running. Let it cool.</li>
        <li>Keep the miner on your home network only. Do not forward its port to the internet.</li>
        <li>If other people share your network, turn on the one-time-code login on the Security page.</li>
        <li>Download firmware only from your own GitHub releases page or the project you trust, and check the SHA256 value if it is listed.</li>
      </ul>
    </section>
  </div>
  `,
  styles: [`
    .guide { max-width: 980px; margin: 0 auto; padding: 0 0 2rem; color: #c9d9e2; line-height: 1.55; }
    .g-intro { margin: 0.5rem 0 1rem; }
    .g-toc { display: flex; flex-wrap: wrap; gap: 0.4rem; margin-bottom: 1rem; }
    .g-toc a { font-size: 0.72rem; letter-spacing: 0.08em; text-transform: uppercase; padding: 0.3rem 0.7rem; border: 1px solid #1f4150; color: #7fd8e8; text-decoration: none; }
    .g-toc a:hover, .g-toc a:focus-visible { background: #22d3ee; color: #04222a; }
    .g-card { background: #0b1620; border: 1px solid #1f4150; padding: 0.9rem 1.1rem; margin-bottom: 0.9rem; scroll-margin-top: 80px; }
    .g-card h2 { font-size: 0.9rem; letter-spacing: 0.14em; text-transform: uppercase; color: #7fd8e8; margin: 0 0 0.6rem; }
    .g-card h3 { font-size: 0.8rem; color: #e6edf3; margin: 0 0 0.3rem; }
    .g-card ul, .g-card ol { margin: 0.2rem 0 0.4rem 1.2rem; padding: 0; }
    .g-card li { margin-bottom: 0.3rem; }
    .g-card a { color: #22d3ee; }
    .g-card code { background: #0f2230; padding: 0 0.3rem; }
    .g-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 1rem; }
    @media (max-width: 800px) { .g-grid { grid-template-columns: 1fr; } }
    .g-t { width: 100%; border-collapse: collapse; font-size: 0.88rem; }
    .g-t th, .g-t td { background: transparent; text-align: left; padding: 0.4rem 0.6rem; border-bottom: 1px solid rgba(31, 65, 80, 0.6); vertical-align: top; }
    .g-t th { color: #8fa9b6; font-weight: 600; font-size: 0.72rem; letter-spacing: 0.08em; text-transform: uppercase; }
  `],
})
export class GuideComponent {
  public rows: Row[] = [
    { sign: 'Hashrate lower than usual', cause: 'Heat, dust, a weak supply, or settings that are too low on voltage', action: 'Check temperature and input voltage, clean the heatsink and fans, then look at the Lab chip check.' },
    { sign: 'Temperatures slowly climbing over weeks', cause: 'Dust, tired fan or dry paste', action: 'Clean first. If it does not help, check the thermal paste.' },
    { sign: 'One chip has far more errors than the others', cause: 'Heatsink seating or paste over that chip', action: 'Re-seat or re-paste. Try a little more voltage as a stop-gap.' },
    { sign: 'Many rejected shares', cause: 'Settings too aggressive, or a poor connection to the pool', action: 'Raise voltage a step or lower frequency. Check Wi-Fi and the pool ping on the dashboard.' },
    { sign: 'No shares for a while', cause: 'Pool lost, network down or the miner is stuck', action: 'Check the pool tile. The stall watchdog restarts the miner after about 20 minutes.' },
    { sign: 'Random restarts', cause: 'Low input voltage, a loose connector or overheating', action: 'Check the input voltage reading and cable. Look at the last reset reason in the diagnostics report.' },
    { sign: 'Fan loud or rattling', cause: 'Dust or a failing fan bearing', action: 'Clean it. Replace the fan if the noise stays.' },
    { sign: 'Miner will not show on the network', cause: 'Wi-Fi changed or weak signal', action: 'Use the setup page the miner opens when it cannot join, or the backup Wi-Fi network.' },
  ];
  public go(id: string, ev: Event): void {
    ev.preventDefault();
    document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
}

# Voxel Poker

A voxel-styled Texas Hold'em game that runs in the browser, with bots or friends over LAN.

## Play

- **Solo:** open `index.html` in a browser.
- **With friends (LAN):** run the server (Node.js, no dependencies):

  ```sh
  node server.js            # or: PORT=9000 node server.js
  ```

  Open the printed address, choose **Play with friends (LAN)**, and share the LAN address with others on your network.

## Voxel 7s slot machine

A separate single-player slot machine: open `slots.html`, or choose **Slot machine** on the start screen.

- 5 reels, 10 paylines; wins pay left to right as a multiple of the bet per line.
- **Wild** stands in for every symbol except Scatter.
- **3+ Scatters** anywhere pay on the total bet and give 10 free spins, where every win pays double.
- Pays back about 96% of bets over time (simulated over 4 million spins).
- Controls: `Space` spin (press again to stop the reels early), `↑`/`↓` bet, `A` auto spin, `P` paytable, `M` sound. You can also pull the lever or press the buttons on the machine.
- Credits are saved in the browser; when you run out you can take 10,000 free ones.

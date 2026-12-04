import { network } from "hardhat";
import { parseEther, formatEther, zeroAddress } from "viem";
import * as fs from "fs";
import * as readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";

const LABELS = ["Admin (0)", "Venditore (1)", "Cliente A (2)", "Cliente B (3)"];
const FACTORY_FILE = "factory-address.json";

// messaggio d'errore leggibile da un errore viem
const errMsg = (error: any) => error?.cause?.reason || error?.shortMessage || error?.message || "Errore";

// evita che "" diventi 0
const parseIndex = (raw: string) => (raw.trim() === "" ? NaN : Number(raw.trim()));

async function main() {
  const { viem } = await network.create();
  const publicClient = await viem.getPublicClient();
  const testClient = await viem.getTestClient();
  const wallets = await viem.getWalletClients();

  // VARIE FUNZIONI

  // se ho già fatto factory.ts tutto apposto, altrimenti lo fa da zero
  async function loadOrDeployFactory() {
    if (fs.existsSync(FACTORY_FILE)) {
      try {
        const saved = JSON.parse(fs.readFileSync(FACTORY_FILE, "utf8"));
        if (typeof saved?.address === "string" && saved.address.startsWith("0x")) {
          const code = await publicClient.getCode({ address: saved.address as `0x${string}` });
          if (code && code !== "0x") {
            console.log(`Factory caricata da ${FACTORY_FILE}: ${saved.address}`);
            return await viem.getContractAt("AuctionFactory", saved.address as `0x${string}`);
          }
        }
      } catch {
        // JSON non valido o corrotto: verrà eseguito un nuovo deploy
      }
    }

    console.log("Factory non trovata sulla rete: deploy di AuctionFactory in corso...");
    const deployed = await viem.deployContract("AuctionFactory");
    fs.writeFileSync(FACTORY_FILE, JSON.stringify({ address: deployed.address }, null, 2));
    console.log(`AuctionFactory deployata a ${deployed.address} (salvata in ${FACTORY_FILE})`);
    return deployed;
  }

  const factory = await loadOrDeployFactory();

  const rl = readline.createInterface({ input, output });
  let currentUser = wallets[2];

  // stampa i saldi dei 4 account predefiniti ed eventualmente del contratto asta
  async function printBalances(auctionAddress?: `0x${string}`) {
    console.log("\n--- SALDI (ETH) ---");
    for (let i = 0; i < LABELS.length; i++) {
      const bal = await publicClient.getBalance({ address: wallets[i].account.address });
      console.log(`   ${LABELS[i]}: ${Number(formatEther(bal)).toFixed(4)}`);
    }
    if (auctionAddress) {
      const bal = await publicClient.getBalance({ address: auctionAddress });
      console.log(`   Contratto asta: ${Number(formatEther(bal)).toFixed(4)}`);
    }
  }

  // permette di scegliere o cambiare l'account con cui inviare le transazioni
  async function selectAccount() {
    LABELS.forEach((label, i) => console.log(`[${i}] ${label} ${wallets[i].account.address}`));
    const idx = parseIndex(await rl.question("Con quale account vuoi operare? "));
    if (!Number.isInteger(idx) || idx < 0 || idx >= LABELS.length) {
      console.log("Account non valido, resto su quello attuale.");
      return;
    }
    currentUser = wallets[idx];
    console.log(`Connesso come ${LABELS[idx]}`);
  }

  // chiede l'id di un'asta e restituisce il suo indirizzo (null se assente o non valido)
  async function askAuction(question: string): Promise<`0x${string}` | null> {
    const all = await factory.read.getAllAuctions();
    if (all.length === 0) {
      console.log("Nessuna asta presente.");
      return null;
    }
    const id = parseIndex(await rl.question(question));
    if (!Number.isInteger(id) || id < 0 || id >= all.length) {
      console.log("ID asta non valido.");
      return null;
    }
    return all[id];
  }

  // distingue stato aperto, scaduto, concluso (con/senza offerte) e annullato
  async function describeAuctionState(address: `0x${string}`, now: bigint) {
    const auction = await viem.getContractAt("Auction", address);
    const [state, endTime, highestBidder, highestBid] = await Promise.all([
      auction.read.state(),
      auction.read.endTime(),
      auction.read.highestBidder(),
      auction.read.highestBid(),
    ]);

    if (state === 0)
      return now < endTime ? `APERTA (scade tra ${endTime - now}s)`
        : "SCADUTA (in attesa di chiusura con opzione 4)";

    // legge l'evento AuctionEnded per distinguere chiusura naturale e annullamento admin
    const endedLogs = await auction.getEvents.AuctionEnded(undefined, { fromBlock: 0n });
    const lastLog = endedLogs[endedLogs.length - 1];
    const eventWinner = lastLog?.args?.winner;

    if (highestBidder !== zeroAddress)
      return eventWinner === zeroAddress
        ? `ANNULLATA dall'Admin (offerta di ${formatEther(highestBid)} ETH rimborsabile)`
        : `CONCLUSA CON SUCCESSO (vincitore: ${highestBidder}, ${formatEther(highestBid)} ETH)`;

    if (lastLog?.blockNumber !== undefined) {
      const endBlock = await publicClient.getBlock({ blockNumber: lastLog.blockNumber });
      if (endBlock.timestamp < endTime)
        return "ANNULLATA dall'Admin (senza offerte)";
    }
    return "CONCLUSA SENZA OFFERTE (nessun vincitore)";
  }

  // MENU E SCELTE CONSEGUENTI

  console.log("\n=== CLI DELLE ASTE ===");
  await printBalances();
  await selectAccount();

  let running = true;
  try {
    while (running) {
      console.log(`\n--- MENU (${LABELS[wallets.indexOf(currentUser)]}) ---`);
      console.log("1. Visualizza le aste");
      console.log("2. Crea un'asta");
      console.log("3. Fai un'offerta");
      console.log("4. Chiudi un'asta");
      console.log("5. Preleva fondi / rimborsi");
      console.log("6. Annulla un'asta (Admin)");
      console.log("7. Pausa / riattiva la Factory (Admin)");
      console.log("8. Cambia account");
      console.log("0. Esci");

      const choice = await rl.question("\nScelta: ");

      switch (choice.trim()) {
        // elenco completo delle aste con stato reale, puntata minima e credito prelevabile
        case "1": {
          const all = await factory.read.getAllAuctions();
          if (all.length === 0) {
            console.log("Nessuna asta presente.");
            break;
          }
          const now = (await publicClient.getBlock()).timestamp;
          for (let i = 0; i < all.length; i++) {
            const a = await viem.getContractAt("Auction", all[i]);
            const [item, startingPrice, minIncrement, highestBid, highestBidder, seller, pending, statusLabel] =
              await Promise.all([
                a.read.item(),
                a.read.startingPrice(),
                a.read.minIncrement(),
                a.read.highestBid(),
                a.read.highestBidder(),
                a.read.seller(),
                a.read.pendingReturns([currentUser.account.address]),
                describeAuctionState(all[i], now),
              ]);
            const minNext = highestBid === 0n ? startingPrice : highestBid + minIncrement;
            console.log(`[${i}] ${item} (${all[i]})`);
            console.log(`    Stato: ${statusLabel}`);
            console.log(
              highestBidder === zeroAddress
                ? `    Nessuna offerta (base: ${formatEther(startingPrice)} ETH, minima: ${formatEther(minNext)} ETH)`
                : `    Offerta attuale: ${formatEther(highestBid)} ETH da ${highestBidder} (prossima minima: ${formatEther(minNext)} ETH)`
            );
            console.log(`    Venditore: ${seller}`);
            console.log(`    Tuo credito prelevabile: ${formatEther(pending)} ETH`);
          }
          break;
        }

        // creazione di una nuova asta tramite la factory con validazione degli input
        case "2": {
          if (await factory.read.paused()) {
            console.log("La Factory è in pausa: riattivala prima con l'opzione 7 (Admin).");
            break;
          }
          const item = (await rl.question("Nome dell'oggetto: ")).trim();
          const priceStr = (await rl.question("Prezzo base in ETH (es. 1): ")).trim();
          const incrementStr = (await rl.question("Incremento minimo in ETH (es. 0.1): ")).trim();
          const durationStr = (await rl.question("Durata in secondi (es. 3600): ")).trim();

          if (!item) {
            console.log("Il nome dell'oggetto non può essere vuoto.");
            break;
          }

          let startingPrice: bigint;
          let minIncrement: bigint;
          let duration: bigint;
          try {
            startingPrice = parseEther(priceStr);
            minIncrement = parseEther(incrementStr);
            if (!/^\d+$/.test(durationStr)) throw new Error("Durata non valida");
            duration = BigInt(durationStr);
          } catch {
            console.log("Valori non validi: inserisci importi ETH validi e una durata intera positiva.");
            break;
          }

          if (startingPrice <= 0n || minIncrement <= 0n || duration <= 0n) {
            console.log("Prezzo base, incremento minimo e durata devono essere maggiori di 0.");
            break;
          }

          try {
            const hash = await factory.write.createAuction(
              [item, startingPrice, minIncrement, duration],
              { account: currentUser.account },
            );
            await publicClient.waitForTransactionReceipt({ hash });
            const count = await factory.read.getAuctionsCount();
            console.log(`Asta creata! ID ${count - 1n}, venditore ${currentUser.account.address}`);
          } catch (error: any) {
            console.log(`Creazione rifiutata: ${errMsg(error)}`);
          }
          break;
        }

        // invio di un'offerta verificando stato, scadenza, venditore e soglia minima
        case "3": {
          const address = await askAuction("ID dell'asta: ");
          if (!address) break;
          const auction = await viem.getContractAt("Auction", address);
          const [state, endTime, seller, startingPrice, minIncrement, highestBid] = await Promise.all([
            auction.read.state(),
            auction.read.endTime(),
            auction.read.seller(),
            auction.read.startingPrice(),
            auction.read.minIncrement(),
            auction.read.highestBid(),
          ]);
          const now = (await publicClient.getBlock()).timestamp;

          if (state !== 0) {
            console.log(`Impossibile offrire: ${await describeAuctionState(address, now)}.`);
            break;
          }
          if (now >= endTime) {
            console.log("Asta già scaduta: non accetta nuove offerte (chiudila con opzione 4).");
            break;
          }
          if (seller.toLowerCase() === currentUser.account.address.toLowerCase()) {
            console.log("Il venditore non può fare offerte sulla propria asta.");
            break;
          }

          const minNext = highestBid === 0n ? startingPrice : highestBid + minIncrement;
          const amountStr = (await rl.question(`Importo in ETH (minimo ${formatEther(minNext)} ETH): `)).trim();
          let value: bigint;
          try {
            if (!amountStr) throw new Error("Importo vuoto");
            value = parseEther(amountStr);
          } catch {
            console.log("Importo ETH non valido.");
            break;
          }

          if (value < minNext) {
            console.log(`Offerta troppo bassa: il minimo richiesto è ${formatEther(minNext)} ETH.`);
            break;
          }

          try {
            const hash = await auction.write.bid({ value, account: currentUser.account });
            await publicClient.waitForTransactionReceipt({ hash });
            console.log(`Offerta di ${amountStr} ETH registrata!`);
            await printBalances(address);
          } catch (error: any) {
            console.log(`Offerta rifiutata: ${errMsg(error)}`);
          }
          break;
        }

        // chiusura asta alla scadenza, distinguendo chiusura con vincitore o senza offerte
        case "4": {
          const address = await askAuction("ID dell'asta da chiudere: ");
          if (!address) break;
          const auction = await viem.getContractAt("Auction", address);
          const [state, endTime] = await Promise.all([auction.read.state(), auction.read.endTime()]);
          const now = (await publicClient.getBlock()).timestamp;

          if (state !== 0) {
            console.log(`Asta già chiusa: ${await describeAuctionState(address, now)}.`);
            break;
          }

          // avanzamento del tempo
          if (now < endTime) {
            const answer = await rl.question(`Scade tra ${endTime - now}s. Avanzare il tempo (vale per tutte le aste)? (s/n) `);
            if (answer.trim().toLowerCase() !== "s") break;
            await testClient.increaseTime({ seconds: Number(endTime - now) + 1 });
            await testClient.mine({ blocks: 1 });
          }

          try {
            const hash = await auction.write.end({ account: currentUser.account });
            await publicClient.waitForTransactionReceipt({ hash });
            const [winner, finalBid] = await Promise.all([
              auction.read.highestBidder(),
              auction.read.highestBid(),
            ]);
            if (winner === zeroAddress)
              console.log("Asta chiusa senza offerte: nessun vincitore e nessun fondo da prelevare.");
            else
              console.log(`Asta conclusa con successo! Vincitore: ${winner} con ${formatEther(finalBid)} ETH (il venditore può incassare con opzione 5).`);
          } catch (error: any) {
            console.log(`Chiusura rifiutata: ${errMsg(error)}`);
          }
          break;
        }

        // prelievo di rimborsi o ricavi con controllo del credito disponibile
        case "5": {
          const address = await askAuction("ID dell'asta: ");
          if (!address) break;
          const auction = await viem.getContractAt("Auction", address);
          const pending = await auction.read.pendingReturns([currentUser.account.address]);

          if (pending === 0n) {
            const [state, endTime, highestBidder, seller] = await Promise.all([
              auction.read.state(),
              auction.read.endTime(),
              auction.read.highestBidder(),
              auction.read.seller(),
            ]);
            const now = (await publicClient.getBlock()).timestamp;
            const me = currentUser.account.address.toLowerCase();

            if (state === 0 && now >= endTime)
              console.log("Nessun fondo prelevabile ora: l'asta è scaduta ma non ancora chiusa (usa prima l'opzione 4).");
            else if (state === 0 && highestBidder.toLowerCase() === me)
              console.log("Sei attualmente il miglior offerente: i tuoi fondi restano bloccati finché qualcuno non rilancia o l'asta viene annullata.");
            else if (state === 0 && seller.toLowerCase() === me)
              console.log("Sei il venditore: potrai prelevare il ricavato solo dopo la chiusura dell'asta.");
            else
              console.log("Nessun fondo disponibile per il prelievo su questa asta.");
            break;
          }

          try {
            const hash = await auction.write.withdraw({ account: currentUser.account });
            await publicClient.waitForTransactionReceipt({ hash });
            console.log(`Prelevati ${formatEther(pending)} ETH!`);
            await printBalances(address);
          } catch (error: any) {
            console.log(`Prelievo rifiutato: ${errMsg(error)}`);
          }
          break;
        }

        // annullamento anticipato dell'asta riservato all'admin
        case "6": {
          const address = await askAuction("ID dell'asta da annullare: ");
          if (!address) break;
          const auction = await viem.getContractAt("Auction", address);
          const [owner, state, highestBidder, highestBid] = await Promise.all([
            auction.read.owner(),
            auction.read.state(),
            auction.read.highestBidder(),
            auction.read.highestBid(),
          ]);

          if (owner.toLowerCase() !== currentUser.account.address.toLowerCase()) {
            console.log("Solo l'Admin (owner) può annullare un'asta.");
            break;
          }
          if (state !== 0) {
            const now = (await publicClient.getBlock()).timestamp;
            console.log(`Impossibile annullare: ${await describeAuctionState(address, now)}.`);
            break;
          }

          try {
            const hash = await auction.write.cancelAuction({ account: currentUser.account });
            await publicClient.waitForTransactionReceipt({ hash });
            if (highestBidder === zeroAddress)
              console.log("Asta annullata (non erano presenti offerte).");
            else
              console.log(`Asta annullata! L'offerta di ${formatEther(highestBid)} ETH di ${highestBidder} è ora rimborsabile (opzione 5).`);
          } catch (error: any) {
            console.log(`Annullamento rifiutato: ${errMsg(error)}`);
          }
          break;
        }

        // blocco o riattivazione della creazione di nuove aste
        case "7": {
          const [owner, paused] = await Promise.all([factory.read.owner(), factory.read.paused()]);
          if (owner.toLowerCase() !== currentUser.account.address.toLowerCase()) {
            console.log("Solo l'Admin (owner) può mettere in pausa o riattivare la Factory.");
            break;
          }
          try {
            const hash = paused ? await factory.write.unpause({ account: currentUser.account })
              : await factory.write.pause({ account: currentUser.account });
            await publicClient.waitForTransactionReceipt({ hash });
            console.log(paused ? "Factory riattivata." : "Factory in pausa: nuove aste bloccate.");
          } catch (error: any) {
            console.log(`Operazione rifiutata: ${errMsg(error)}`);
          }
          break;
        }

        case "8":
          await selectAccount();
          break;

        case "0":
          running = false;
          break;

        default:
          console.log("Scelta non valida.");
      }
    }
  } finally {
    rl.close();
  }
}

main().catch(console.error);

import { network } from "hardhat";
import { parseEther, formatEther } from "viem";
import * as fs from "fs";
import * as readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";

const LABELS = ["Admin (0)", "Venditore (1)", "Cliente A (2)", "Cliente B (3)"];

// Messaggio d'errore leggibile da un errore viem
const errMsg = (error: any) => error?.cause?.reason || error?.shortMessage || "Errore";

async function main() {
  const { viem } = await network.create();
  const publicClient = await viem.getPublicClient();
  const testClient = await viem.getTestClient();
  const wallets = await viem.getWalletClients();

  if (!fs.existsSync("factory-address.json")) {
    console.log("Prima esegui: npx hardhat run scripts/run-factory.ts --network localhost");
    return;
  }
  const { address: FACTORY_ADDRESS } = JSON.parse(fs.readFileSync("factory-address.json", "utf8"));

  // Se il nodo è stato riavviato la chain è vuota: l'indirizzo salvato non contiene più un contratto
  const code = await publicClient.getCode({ address: FACTORY_ADDRESS });
  if (!code || code === "0x") {
    console.log(`Nessun contratto a ${FACTORY_ADDRESS}. Rilancia run-factory.ts con --network localhost.`);
    return;
  }
  const factory = await viem.getContractAt("AuctionFactory", FACTORY_ADDRESS);

  const rl = readline.createInterface({ input, output });
  let currentUser = wallets[2];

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

  async function selectAccount() {
    LABELS.forEach((label, i) => console.log(`[${i}] ${label} ${wallets[i].account.address}`));
    const idx = Number(await rl.question("Con quale account vuoi operare? "));
    if (!Number.isInteger(idx) || idx < 0 || idx >= LABELS.length) {
      console.log("Account non valido, resto su quello attuale.");
      return;
    }
    currentUser = wallets[idx];
    console.log(`Connesso come ${LABELS[idx]}`);
  }

  // Chiede l'ID di un'asta e restituisce il suo indirizzo (null se non valido)
  async function askAuction(question: string): Promise<`0x${string}` | null> {
    const all = await factory.read.getAllAuctions();
    const id = Number(await rl.question(question));
    if (!Number.isInteger(id) || !all[id]) {
      console.log("ID asta non valido.");
      return null;
    }
    return all[id];
  }

  console.log("\n=== CLI DELLE ASTE ===");
  await printBalances();
  await selectAccount();

  let running = true;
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
      case "1": {
        const all = await factory.read.getAllAuctions();
        if (all.length === 0) console.log("Nessuna asta presente.");
        for (let i = 0; i < all.length; i++) {
          const a = await viem.getContractAt("Auction", all[i]);
          const open = (await a.read.state()) === 0;
          const pending = await a.read.pendingReturns([currentUser.account.address]);
          console.log(`[${i}] ${await a.read.item()} - ${open ? "APERTA" : "CHIUSA/ANNULLATA"}`);
          console.log(`    Offerta: ${formatEther(await a.read.highestBid())} ETH da ${await a.read.highestBidder()}`);
          console.log(`    Venditore: ${await a.read.seller()}`);
          console.log(`    Tuo credito prelevabile: ${formatEther(pending)} ETH`);
        }
        break;
      }

      case "2": {
        const item = await rl.question("Nome dell'oggetto: ");
        const price = await rl.question("Prezzo base in ETH (es. 1): ");
        const increment = await rl.question("Incremento minimo in ETH (es. 0.1): ");
        const duration = await rl.question("Durata in secondi (es. 3600): ");
        try {
          const hash = await factory.write.createAuction(
            [item, parseEther(price), parseEther(increment), BigInt(duration)],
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

      case "3": {
        const address = await askAuction("ID dell'asta: ");
        if (!address) break;
        const amount = await rl.question("Importo in ETH: ");
        const auction = await viem.getContractAt("Auction", address);
        try {
          const hash = await auction.write.bid({ value: parseEther(amount), account: currentUser.account });
          await publicClient.waitForTransactionReceipt({ hash });
          console.log(`Offerta di ${amount} ETH registrata!`);
          await printBalances(address);
        } catch (error: any) {
          console.log(`Offerta rifiutata: ${errMsg(error)}`);
        }
        break;
      }

      case "4": {
        const address = await askAuction("ID dell'asta da chiudere: ");
        if (!address) break;
        const auction = await viem.getContractAt("Auction", address);

        // Su Hardhat si può far avanzare il tempo per simulare la scadenza
        const endTime = await auction.read.endTime();
        const now = (await publicClient.getBlock()).timestamp;
        if (now < endTime) {
          const answer = await rl.question(`Scade tra ${endTime - now}s. Avanzare il tempo (vale per tutte le aste)? (s/n) `);
          if (answer.trim().toLowerCase() !== "s") break;
          await testClient.increaseTime({ seconds: Number(endTime - now) + 1 });
          await testClient.mine({ blocks: 1 });
        }
        try {
          const hash = await auction.write.end({ account: currentUser.account });
          await publicClient.waitForTransactionReceipt({ hash });
          console.log(`Asta chiusa! Vincitore: ${await auction.read.highestBidder()} con ${formatEther(await auction.read.highestBid())} ETH`);
        } catch (error: any) {
          console.log(`Chiusura rifiutata: ${errMsg(error)}`);
        }
        break;
      }

      case "5": {
        const address = await askAuction("ID dell'asta: ");
        if (!address) break;
        const auction = await viem.getContractAt("Auction", address);
        try {
          const hash = await auction.write.withdraw({ account: currentUser.account });
          await publicClient.waitForTransactionReceipt({ hash });
          console.log("Fondi prelevati!");
          await printBalances(address);
        } catch (error: any) {
          console.log(`Prelievo rifiutato: ${errMsg(error)}`);
        }
        break;
      }

      case "6": {
        const address = await askAuction("ID dell'asta da annullare: ");
        if (!address) break;
        const auction = await viem.getContractAt("Auction", address);
        try {
          const hash = await auction.write.cancelAuction({ account: currentUser.account });
          await publicClient.waitForTransactionReceipt({ hash });
          console.log("Asta annullata. L'offerta in corso è rimborsabile (opzione 5).");
        } catch (error: any) {
          console.log(`Annullamento rifiutato: ${errMsg(error)}`);
        }
        break;
      }

      case "7": {
        const paused = await factory.read.paused();
        try {
          const hash = paused
            ? await factory.write.unpause({ account: currentUser.account })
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

  rl.close();
}

main().catch(console.error);
# Honey, You Owe Me 💸

Split a Chase credit card export with your partner and open prefilled Venmo requests.

1. **Import** a CSV from Chase (credit card activity).
2. **Review** her share of each charge. The default % and merchant rules are saved on your device.
3. **Send** one request per day, week or category, or one for everything.

## How it splits

- A **return** uses the same % as the purchase it matches, and is sent with it.
- **Other credits**, such as a card's travel credit, aren't shared until you give them a %.
- The **date range** decides what gets requested. Search only filters the table.
- Once a request is **sent**, its charges are locked. They aren't requested again if you regroup, reload or import an overlapping CSV. **Undo** unlocks them.

## Privacy

There is no server. The CSV and sent requests are kept in this browser's local storage so a reload doesn't lose your place, and anyone using the browser can see them. **New CSV** clears the transactions but keeps the sent requests. Amounts and notes leave the device only when you open a request in Venmo.

## Development

Plain HTML and JavaScript with no build step. `logic.js` holds the parsing and money logic, `app.js` the interface, and `sw.js` offline support. Open `index.html` to run it, and run the tests with:

```bash
node --test
```

Never commit a real export; this repo is public.

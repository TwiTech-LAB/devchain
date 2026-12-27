/** The phones that use only a VM, as the reset dialog shows them. */
export interface PhonesBeforeReset {
  /** False if Home cannot read the phones of this VM. */
  readable: boolean;
  /** The phones that a reset saves. */
  phones: Array<{ kid: string; name?: string }>;
  /** How many more phones there are, which were never verified or scanned. */
  notSaved: number;
}

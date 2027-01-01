import config from '../config';

/** Deployed contract ids by contract name. Unconfigured contracts map to ''. */
export function getContractAddresses(): Record<string, string> {
  return {
    register: config.registerContractId,
    progress: config.progressContractId,
    connection: config.connectionContractId,
    subscription: config.subscriptionContractId,
    player_token: config.playerTokenContractId,
  };
}

import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { Feed } from "../models";
import { rssParser } from "../lib/rssParser";
import { getFavicon } from "../utils";
import { updateSiteFeed } from "../services/indexeddbService";

export async function fetchFeed(
  queryClient: QueryClient,
  feedUrl: string,
  storedFeed: Feed,
): Promise<Feed> {
  const parsedFeed = await rssParser.parseURL(feedUrl);
  const favicon = await getFavicon(parsedFeed.link);
  const cached = queryClient.getQueryData<Feed>(["feed", feedUrl]);
  const feed: Feed = {
    ...parsedFeed,
    url: feedUrl,
    favicon,
    visited: cached?.visited ?? storedFeed.visited ?? {},
    priority: storedFeed.priority,
    loaded: true,
  };
  updateSiteFeed(feed).catch(console.error);
  return feed;
}

export function useFeedQuery(feedUrl: string, storedFeed: Feed) {
  const queryClient = useQueryClient();

  return useQuery({
    queryKey: ["feed", feedUrl],
    queryFn: async () => fetchFeed(queryClient, feedUrl, storedFeed),
    staleTime: 5 * 60 * 1000,
    refetchInterval: 15 * 60 * 1000,
    placeholderData: { ...storedFeed, items: storedFeed.items ?? [], loaded: false },
  });
}

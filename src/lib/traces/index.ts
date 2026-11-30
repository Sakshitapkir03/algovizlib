import { climbingStairsTrace } from "./dynamic-programming/climbing-stairs";
import { coinChangeTrace } from "./dynamic-programming/coin-change";
import { editDistanceTrace } from "./dynamic-programming/edit-distance";
import { houseRobberTrace } from "./dynamic-programming/house-robber";
import { longestCommonSubsequenceTrace } from "./dynamic-programming/longest-common-subsequence";
import { dailyTemperaturesTrace } from "./stack/daily-temperatures";
import { decodeStringTrace } from "./stack/decode-string";
import { evaluateReversePolishNotationTrace } from "./stack/evaluate-reverse-polish-notation";
import { largestRectangleInHistogramTrace } from "./stack/largest-rectangle-in-histogram";
import { validParenthesesTrace } from "./stack/valid-parentheses";
import { firstMissingPositiveTrace } from "./arrays-hashing/first-missing-positive";
import { groupAnagramsTrace } from "./arrays-hashing/group-anagrams";
import { longestConsecutiveSequenceTrace } from "./arrays-hashing/longest-consecutive-sequence";
import { twoSumTrace } from "./arrays-hashing/two-sum";
import { validAnagramTrace } from "./arrays-hashing/valid-anagram";
import { combinationSumTrace } from "./backtracking/combination-sum";
import { nQueensTrace } from "./backtracking/n-queens";
import { permutationsTrace } from "./backtracking/permutations";
import { subsetsTrace } from "./backtracking/subsets";
import { sumOfAllSubsetXorTotalsTrace } from "./backtracking/sum-of-all-subset-xor-totals";
import { circularArrayLoopTrace } from "./fast-slow-pointers/circular-array-loop";
import { findTheDuplicateNumberTrace } from "./fast-slow-pointers/find-the-duplicate-number";
import { linkedListCycleTrace } from "./fast-slow-pointers/linked-list-cycle";
import { linkedListCycleIiTrace } from "./fast-slow-pointers/linked-list-cycle-ii";
import { middleOfTheLinkedListTrace } from "./fast-slow-pointers/middle-of-the-linked-list";
import { candyTrace } from "./greedy/candy";
import { gasStationTrace } from "./greedy/gas-station";
import { jumpGameTrace } from "./greedy/jump-game";
import { lemonadeChangeTrace } from "./greedy/lemonade-change";
import { partitionLabelsTrace } from "./greedy/partition-labels";
import { findPivotIndexTrace } from "./prefix-sum/find-pivot-index";
import { rangeSumQueriesTrace } from "./prefix-sum/range-sum-queries";
import { subarraySumEqualsKTrace } from "./prefix-sum/subarray-sum-equals-k";
import { productOfArrayExceptSelfTrace } from "./prefix-sum/product-of-array-except-self";
import { submatricesThatSumToTargetTrace } from "./prefix-sum/submatrices-that-sum-to-target";
import { meetingRoomsTrace } from "./intervals/meeting-rooms";
import { mergeIntervalsTrace } from "./intervals/merge-intervals";
import { insertIntervalTrace } from "./intervals/insert-interval";
import { nonOverlappingIntervalsTrace } from "./intervals/non-overlapping-intervals";
import { minimumIntervalToIncludeEachQueryTrace } from "./intervals/minimum-interval-to-include-each-query";
import { singleNumberTrace } from "./bit-manipulation/single-number";
import { countingBitsTrace } from "./bit-manipulation/counting-bits";
import { singleNumberIITrace } from "./bit-manipulation/single-number-ii";
import { sumOfTwoIntegersTrace } from "./bit-manipulation/sum-of-two-integers";
import { shortestPathVisitingAllNodesTrace } from "./bit-manipulation/shortest-path-visiting-all-nodes";
import { longestCommonPrefixTrace } from "./trie/longest-common-prefix";
import { implementTrieTrace } from "./trie/implement-trie";
import { designAddAndSearchWordsTrace } from "./trie/design-add-and-search-words";
import { replaceWordsTrace } from "./trie/replace-words";
import { wordSearchIITrace } from "./trie/word-search-ii";
import { findIfPathExistsInGraphTrace } from "./advanced-graphs/find-if-path-exists-in-graph";
import { courseScheduleTrace } from "./advanced-graphs/course-schedule";
import { networkDelayTimeTrace } from "./advanced-graphs/network-delay-time";
import { redundantConnectionTrace } from "./advanced-graphs/redundant-connection";
import { alienDictionaryTrace } from "./advanced-graphs/alien-dictionary";
import { implementQueueUsingStacksTrace } from "./design/implement-queue-using-stacks";
import { minStackTrace } from "./design/min-stack";
import { lruCacheTrace } from "./design/lru-cache";
import { timeBasedKeyValueStoreTrace } from "./design/time-based-key-value-store";
import { lfuCacheTrace } from "./design/lfu-cache";
import { chargedTwiceTrace } from "./system-design/charged-twice";
import { oneServerTrace } from "./system-design/one-server";
import { slowServerTrace } from "./system-design/slow-server";
import { vanishedCommentTrace } from "./system-design/vanished-comment";
import { lostUpdateTrace } from "./system-design/lost-update";
import { stalePriceTrace } from "./system-design/stale-price";
import { stampedeTrace } from "./system-design/stampede";
import { retryStormTrace } from "./system-design/retry-storm";
import { hangingDependencyTrace } from "./system-design/hanging-dependency";
import { runawayQueueTrace } from "./system-design/runaway-queue";
import { noisyClientTrace } from "./system-design/noisy-client";
import { hotKeyTrace } from "./system-design/hot-key";
import { floodFillTrace } from "./graphs-bfs/flood-fill";
import { numberOfIslandsTrace } from "./graphs-bfs/number-of-islands";
import { rottingOrangesTrace } from "./graphs-bfs/rotting-oranges";
import { shortestPathInBinaryMatrixTrace } from "./graphs-bfs/shortest-path-in-binary-matrix";
import { wordLadderTrace } from "./graphs-bfs/word-ladder";
import { findMedianFromDataStreamTrace } from "./heap/find-median-from-data-stream";
import { kClosestPointsToOriginTrace } from "./heap/k-closest-points-to-origin";
import { kthLargestElementInAnArrayTrace } from "./heap/kth-largest-element-in-an-array";
import { lastStoneWeightTrace } from "./heap/last-stone-weight";
import { topKFrequentElementsTrace } from "./heap/top-k-frequent-elements";
import { kokoEatingBananasTrace } from "./binary-search/koko-eating-bananas";
import { medianOfTwoSortedArraysTrace } from "./binary-search/median-of-two-sorted-arrays";
import { searchInRotatedSortedArrayTrace } from "./binary-search/search-in-rotated-sorted-array";
import { searchInsertPositionTrace } from "./binary-search/search-insert-position";
import { searchSortedArrayTrace } from "./binary-search/search-sorted-array";
import { mergeKSortedListsTrace } from "./linked-list/merge-k-sorted-lists";
import { mergeTwoSortedListsTrace } from "./linked-list/merge-two-sorted-lists";
import { removeNthNodeFromEndTrace } from "./linked-list/remove-nth-node-from-end";
import { reorderListTrace } from "./linked-list/reorder-list";
import { reverseLinkedListTrace } from "./linked-list/reverse-linked-list";
import { longestRepeatingCharacterReplacementTrace } from "./sliding-window/longest-repeating-character-replacement";
import { longestSubstringWithoutRepeatingCharactersTrace } from "./sliding-window/longest-substring-without-repeating-characters";
import { maximumSumSubarrayOfSizeKTrace } from "./sliding-window/maximum-sum-subarray-of-size-k";
import { minimumWindowSubstringTrace } from "./sliding-window/minimum-window-substring";
import { slidingWindowMaximumTrace } from "./sliding-window/sliding-window-maximum";
import { bubbleSortTrace } from "./sorting/bubble-sort";
import { countInversionsTrace } from "./sorting/count-inversions";
import { countingSortTrace } from "./sorting/counting-sort";
import { heapSortTrace } from "./sorting/heap-sort";
import { insertionSortTrace } from "./sorting/insertion-sort";
import { mergeSortTrace } from "./sorting/merge-sort";
import { quickSortTrace } from "./sorting/quick-sort";
import { selectionSortTrace } from "./sorting/selection-sort";
import { containerWithMostWaterTrace } from "./two-pointers/container-with-most-water";
import { pairWithTargetSumTrace } from "./two-pointers/pair-with-target-sum";
import { threeSumTrace } from "./two-pointers/three-sum";
import { trappingRainWaterTrace } from "./two-pointers/trapping-rain-water";
import { validPalindromeTrace } from "./two-pointers/valid-palindrome";
import { binaryTreeMaximumPathSumTrace } from "./trees-dfs/binary-tree-maximum-path-sum";
import { countGoodNodesInBinaryTreeTrace } from "./trees-dfs/count-good-nodes-in-binary-tree";
import { maximumDepthOfBinaryTreeTrace } from "./trees-dfs/maximum-depth-of-binary-tree";
import { pathSumTrace } from "./trees-dfs/path-sum";
import { validateBinarySearchTreeTrace } from "./trees-dfs/validate-binary-search-tree";
import type { Trace, TraceDefinition } from "./types";

export * from "./types";

/**
 * Every problem that can be animated, keyed by "pattern/slug". A problem becomes generatable by adding its trace
 * here (see "How to make a problem generatable" in CLAUDE.md).
 */
const definitions = [
  pairWithTargetSumTrace,
  validPalindromeTrace,
  containerWithMostWaterTrace,
  threeSumTrace,
  trappingRainWaterTrace,
  bubbleSortTrace,
  selectionSortTrace,
  insertionSortTrace,
  countingSortTrace,
  mergeSortTrace,
  quickSortTrace,
  heapSortTrace,
  countInversionsTrace,
  maximumSumSubarrayOfSizeKTrace,
  longestSubstringWithoutRepeatingCharactersTrace,
  longestRepeatingCharacterReplacementTrace,
  minimumWindowSubstringTrace,
  slidingWindowMaximumTrace,
  searchSortedArrayTrace,
  searchInsertPositionTrace,
  searchInRotatedSortedArrayTrace,
  kokoEatingBananasTrace,
  medianOfTwoSortedArraysTrace,
  reverseLinkedListTrace,
  mergeTwoSortedListsTrace,
  removeNthNodeFromEndTrace,
  reorderListTrace,
  mergeKSortedListsTrace,
  maximumDepthOfBinaryTreeTrace,
  pathSumTrace,
  countGoodNodesInBinaryTreeTrace,
  validateBinarySearchTreeTrace,
  binaryTreeMaximumPathSumTrace,
  floodFillTrace,
  numberOfIslandsTrace,
  rottingOrangesTrace,
  shortestPathInBinaryMatrixTrace,
  wordLadderTrace,
  lastStoneWeightTrace,
  kthLargestElementInAnArrayTrace,
  topKFrequentElementsTrace,
  kClosestPointsToOriginTrace,
  findMedianFromDataStreamTrace,
  climbingStairsTrace,
  houseRobberTrace,
  coinChangeTrace,
  longestCommonSubsequenceTrace,
  editDistanceTrace,
  validParenthesesTrace,
  dailyTemperaturesTrace,
  evaluateReversePolishNotationTrace,
  decodeStringTrace,
  largestRectangleInHistogramTrace,
  sumOfAllSubsetXorTotalsTrace,
  subsetsTrace,
  permutationsTrace,
  combinationSumTrace,
  nQueensTrace,
  twoSumTrace,
  validAnagramTrace,
  groupAnagramsTrace,
  longestConsecutiveSequenceTrace,
  firstMissingPositiveTrace,
  linkedListCycleTrace,
  middleOfTheLinkedListTrace,
  linkedListCycleIiTrace,
  findTheDuplicateNumberTrace,
  circularArrayLoopTrace,
  lemonadeChangeTrace,
  jumpGameTrace,
  gasStationTrace,
  partitionLabelsTrace,
  candyTrace,
  findPivotIndexTrace,
  rangeSumQueriesTrace,
  subarraySumEqualsKTrace,
  productOfArrayExceptSelfTrace,
  submatricesThatSumToTargetTrace,
  meetingRoomsTrace,
  mergeIntervalsTrace,
  insertIntervalTrace,
  nonOverlappingIntervalsTrace,
  minimumIntervalToIncludeEachQueryTrace,
  singleNumberTrace,
  countingBitsTrace,
  singleNumberIITrace,
  sumOfTwoIntegersTrace,
  shortestPathVisitingAllNodesTrace,
  longestCommonPrefixTrace,
  implementTrieTrace,
  designAddAndSearchWordsTrace,
  replaceWordsTrace,
  wordSearchIITrace,
  findIfPathExistsInGraphTrace,
  courseScheduleTrace,
  networkDelayTimeTrace,
  redundantConnectionTrace,
  alienDictionaryTrace,
  implementQueueUsingStacksTrace,
  minStackTrace,
  lruCacheTrace,
  timeBasedKeyValueStoreTrace,
  lfuCacheTrace,
  chargedTwiceTrace,
  oneServerTrace,
  slowServerTrace,
  vanishedCommentTrace,
  lostUpdateTrace,
  stalePriceTrace,
  stampedeTrace,
  retryStormTrace,
  hangingDependencyTrace,
  runawayQueueTrace,
  noisyClientTrace,
  hotKeyTrace,
] as const;

// Each definition is typed with its own argument tuple; the registry erases that behind `runTrace`, which
// validates args first.
type AnyTraceDefinition = Omit<TraceDefinition, "run" | "args"> & {
  args: TraceDefinition["args"];
  run: (...args: never[]) => Trace;
};

export const traceRegistry: Readonly<Record<string, AnyTraceDefinition>> = Object.fromEntries(
  definitions.map((d) => [d.problem, d as unknown as AnyTraceDefinition]),
);

export function getTraceDefinition(problem: string): AnyTraceDefinition | undefined {
  return traceRegistry[problem];
}

/** Run a problem's trace on positional JSON args. Throws a readable error on unknown problems or bad args. */
export function runTrace(problem: string, args: unknown[]): Trace {
  const def = getTraceDefinition(problem);
  if (!def) throw new Error(`No trace is registered for "${problem}"`);
  const parsed = def.args.safeParse(args);
  if (!parsed.success) {
    throw new Error(
      `Invalid args for "${problem}": ${parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"} ${i.message}`).join("; ")}`,
    );
  }
  return def.run(...(parsed.data as never[]));
}

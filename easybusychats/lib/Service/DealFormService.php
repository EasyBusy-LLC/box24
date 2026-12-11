<?php

namespace EasyBusyChats\Service;

use Bitrix\Crm\Service\Container;
use Bitrix\Main\Type\Date;
use Bitrix\Main\Type\DateTime;
use EasyBusyChats\Exception\IntegrationException;

/**
 * The fields a new deal must have on this portal, as Bitrix itself checks them, and the conversion
 * of values typed in the chat's "Create deal" dialog into fields for CCrmDeal::Add.
 *
 * The list comes from Bitrix's own add operation, so it includes custom fields marked "Required",
 * fields required in the deal card (also only from a given stage on) and hidden-field rules.
 * Types the dialog cannot edit are returned as `unsupported`; the user then fills the deal in
 * Bitrix's own form.
 */
final class DealFormService
{
    /** Fields createDeal() fills itself. */
    private const OWN_FIELDS = [
        'TITLE', 'CONTACT_ID', 'CONTACT_IDS', 'CLIENT', 'OPENED', 'ASSIGNED_BY_ID',
        'CATEGORY_ID', 'STAGE_ID', 'CURRENCY_ID', 'CREATED_BY_ID', 'MODIFY_BY_ID',
    ];

    /** Required card fields that are not item fields but have their own meaning. */
    private const OPPORTUNITY = 'OPPORTUNITY_WITH_CURRENCY';

    /** System status fields and the status list they take values from. */
    private const STATUS_LISTS = ['SOURCE_ID' => 'SOURCE', 'TYPE_ID' => 'DEAL_TYPE'];

    private const MAX_TEXT = 5000;

    private int $userId;

    public function __construct(int $userId)
    {
        $this->userId = $userId;
    }

    /** Where a new deal starts: the default pipeline and its first stage. */
    public function getStart(): array
    {
        $factory = $this->factory();
        $categoryId = $factory?->getDefaultCategory()?->getId() ?? 0;
        $stageId = (string)\CCrmDeal::GetStartStageID($categoryId);

        return ['categoryId' => (int)$categoryId, 'stageId' => $stageId];
    }

    /**
     * @return array{categoryId:int, stageId:string, fields:list<array>, unsupported:list<array>}
     */
    public function getForm(int $contactId): array
    {
        $start = $this->getStart();
        $form = $start + ['fields' => [], 'unsupported' => []];
        $factory = $this->factory();
        if (!$factory) {
            return $form;
        }

        foreach ($this->getRequiredFieldNames($factory, $start, $contactId) as $name) {
            if (in_array($name, self::OWN_FIELDS, true)) {
                continue;
            }
            $field = $this->describe($factory, $name);
            if ($field === null) {
                continue;
            }
            if ($field['type'] === 'unsupported') {
                $form['unsupported'][] = ['name' => $name, 'title' => $field['title']];
            } else {
                $form['fields'][] = $field;
            }
        }

        return $form;
    }

    /**
     * Checks the dialog's values against the required fields and returns them as CCrmDeal fields.
     * Values for fields that are not required on this portal are ignored.
     */
    public function toDealFields(array $form, array $values): array
    {
        if ($form['unsupported'] !== []) {
            throw new IntegrationException(
                'This deal has required fields that can only be filled in the Bitrix24 deal form.',
                'DEAL_FORM_REQUIRED',
                false,
                ['fields' => array_column($form['unsupported'], 'name')]
            );
        }

        $result = [];
        foreach ($form['fields'] as $field) {
            $name = $field['name'];
            $raw = $values[$name] ?? null;
            $converted = $this->convert($field, $raw);
            if ($converted === null) {
                throw new IntegrationException(
                    sprintf('Fill in the field "%s".', $field['title']),
                    'DEAL_FIELD_INVALID',
                    false,
                    ['field' => $name]
                );
            }
            $result += $converted;
        }

        return $result;
    }

    private function factory(): ?\Bitrix\Crm\Service\Factory
    {
        if (!class_exists(Container::class)) {
            return null;
        }

        return Container::getInstance()->getFactory(\CCrmOwnerType::Deal);
    }

    /** Builds Bitrix's add operation for a deal like ours, without running it, and asks it. */
    private function getRequiredFieldNames(\Bitrix\Crm\Service\Factory $factory, array $start, int $contactId): array
    {
        $item = $factory->createItem([
            'CATEGORY_ID' => $start['categoryId'],
            'STAGE_ID' => $start['stageId'],
        ]);
        $item->setTitle('EasyBusy');
        $item->setAssignedById($this->userId);
        if ($contactId > 0) {
            $item->setContactId($contactId);
        }
        $context = clone Container::getInstance()->getContext();
        $context->setUserId($this->userId);

        return array_values(array_unique(array_map('strval', $factory->getAddOperation($item, $context)->getRequiredFields())));
    }

    private function describe(\Bitrix\Crm\Service\Factory $factory, string $name): ?array
    {
        if ($name === self::OPPORTUNITY) {
            return [
                'name' => $name,
                'title' => (string)$factory->getFieldCaption($name),
                'type' => 'money',
                'multiple' => false,
                'currencies' => $this->currencies(),
                'value' => ['amount' => '', 'currency' => $this->baseCurrency()],
            ];
        }

        $field = $factory->getFieldsCollection()->getField($name);
        if (!$field) {
            // CLIENT is filled by the contact; product rows, UTM and the like need the full form.
            return ['name' => $name, 'title' => (string)$factory->getFieldCaption($name) ?: $name, 'type' => 'unsupported'];
        }

        $title = trim((string)$field->getTitle()) ?: $name;
        $type = (string)$field->getType();
        $userField = $field->isUserField() ? (array)$field->getUserField() : [];
        $settings = is_array($userField['SETTINGS'] ?? null) ? $userField['SETTINGS'] : [];
        $multiple = $field->isMultiple();
        $base = ['name' => $name, 'title' => $title, 'multiple' => $multiple];

        switch ($type) {
            case 'string':
            case 'string_formatted':
                return $base + [
                    'type' => (int)($settings['ROWS'] ?? 1) > 1 ? 'text' : 'string',
                    'maxLength' => (int)($settings['MAX_LENGTH'] ?? 0) ?: 255,
                    'value' => (string)($settings['DEFAULT_VALUE'] ?? ''),
                ];
            case 'url':
                return $base + ['type' => 'url', 'maxLength' => 2000, 'value' => (string)($settings['DEFAULT_VALUE'] ?? '')];
            case 'text':
                return $base + ['type' => 'text', 'maxLength' => self::MAX_TEXT, 'value' => ''];
            case 'integer':
            case 'double':
                $default = $settings['DEFAULT_VALUE'] ?? null;
                $number = $base + ['type' => $type, 'value' => $default === null ? '' : (string)$default];
                if ($name === 'PROBABILITY') {
                    $number += ['min' => 0, 'max' => 100];
                }

                return $number;
            case 'boolean':
                return $base + ['type' => 'boolean', 'value' => (int)($settings['DEFAULT_VALUE'] ?? 0) === 1];
            case 'date':
            case 'datetime':
                return $base + ['type' => $type, 'value' => ''];
            case 'money':
                [$amount, $currency] = array_pad(explode('|', (string)($settings['DEFAULT_VALUE'] ?? ''), 2), 2, '');

                return $base + [
                    'type' => 'money',
                    'multiple' => false,
                    'currencies' => $this->currencies(),
                    'value' => ['amount' => $amount, 'currency' => $currency !== '' ? $currency : $this->baseCurrency()],
                ];
            case 'enumeration':
                $options = $this->enumOptions((int)($userField['ID'] ?? 0));

                return $base + [
                    'type' => 'select',
                    'options' => array_map(static fn(array $o): array => ['value' => $o['value'], 'label' => $o['label']], $options),
                    'value' => array_values(array_column(array_filter($options, static fn(array $o): bool => $o['default']), 'value')),
                ];
            case 'crm_status':
                $entityId = $userField ? (string)($settings['ENTITY_TYPE'] ?? '') : (self::STATUS_LISTS[$name] ?? '');
                if ($entityId === '') {
                    break;
                }

                return $base + ['type' => 'select', 'options' => $this->statusOptions($entityId), 'value' => []];
        }

        return ['name' => $name, 'title' => $title, 'type' => 'unsupported'];
    }

    /** @return array<string, mixed>|null CCrmDeal fields for one form field; null when empty or invalid. */
    private function convert(array $field, mixed $raw): ?array
    {
        $name = $field['name'];
        $multiple = (bool)($field['multiple'] ?? false);

        switch ($field['type']) {
            case 'string':
            case 'url':
            case 'text':
                $value = is_scalar($raw) ? trim((string)$raw) : '';
                if ($value === '' || mb_strlen($value) > (int)$field['maxLength']) {
                    return null;
                }
                if ($field['type'] === 'url' && !preg_match('~^https?://\S+$~i', $value)) {
                    return null;
                }
                if ($field['type'] === 'string' && preg_match('/[\r\n]/', $value)) {
                    $value = preg_replace('/\s+/u', ' ', $value);
                }

                return [$name => $multiple ? [$value] : $value];
            case 'integer':
                $value = is_scalar($raw) ? trim((string)$raw) : '';
                if (!preg_match('/^-?\d{1,15}$/', $value)) {
                    return null;
                }
                $value = (int)$value;
                if ((isset($field['min']) && $value < $field['min']) || (isset($field['max']) && $value > $field['max'])) {
                    return null;
                }

                return [$name => $multiple ? [$value] : $value];
            case 'double':
                $value = $this->number($raw);
                if ($value === null) {
                    return null;
                }

                return [$name => $multiple ? [$value] : $value];
            case 'boolean':
                $value = $raw === true || $raw === 1 || $raw === '1' || $raw === 'Y' ? 1 : 0;

                return [$name => $multiple ? [$value] : $value];
            case 'date':
                $value = is_string($raw) ? $this->date($raw) : null;
                if ($value === null) {
                    return null;
                }

                return [$name => $multiple ? [$value] : $value];
            case 'datetime':
                $value = is_string($raw) ? $this->dateTime($raw) : null;
                if ($value === null) {
                    return null;
                }

                return [$name => $multiple ? [$value] : $value];
            case 'money':
                $raw = is_array($raw) ? $raw : [];
                $amount = $this->number($raw['amount'] ?? null);
                $currency = strtoupper(trim((string)($raw['currency'] ?? '')));
                if ($amount === null || !in_array($currency, array_column($field['currencies'], 'value'), true)) {
                    return null;
                }
                if ($name === self::OPPORTUNITY) {
                    // Bitrix requires an amount above zero for this one.
                    return $amount > 0 ? ['OPPORTUNITY' => $amount, 'CURRENCY_ID' => $currency] : null;
                }

                return [$name => $amount . '|' . $currency];
            case 'select':
                $allowed = array_map('strval', array_column($field['options'], 'value'));
                $picked = array_values(array_unique(array_map(
                    static fn($v): string => is_scalar($v) ? trim((string)$v) : '',
                    is_array($raw) ? $raw : [$raw]
                )));
                $picked = array_values(array_filter($picked, static fn(string $v): bool => $v !== '' && in_array($v, $allowed, true)));
                if ($picked === [] || (!$multiple && count($picked) > 1)) {
                    return null;
                }

                return [$name => $multiple ? $picked : $picked[0]];
        }

        return null;
    }

    private function number(mixed $raw): ?float
    {
        $value = is_scalar($raw) ? str_replace([' ', "\u{00A0}", ','], ['', '', '.'], trim((string)$raw)) : '';
        if (!preg_match('/^-?\d{1,15}(\.\d{1,8})?$/', $value)) {
            return null;
        }

        return (float)$value;
    }

    /** `YYYY-MM-DD` from the dialog, as the portal's own date string. */
    private function date(string $raw): ?string
    {
        $parsed = \DateTime::createFromFormat('!Y-m-d', trim($raw));
        if (!$parsed || $parsed->format('Y-m-d') !== trim($raw)) {
            return null;
        }

        return Date::createFromPhp($parsed)->toString();
    }

    /** `YYYY-MM-DDTHH:MM` in the user's time, as the portal's own date-time string. */
    private function dateTime(string $raw): ?string
    {
        $raw = trim($raw);
        $parsed = \DateTime::createFromFormat('!Y-m-d\TH:i', $raw) ?: \DateTime::createFromFormat('!Y-m-d\TH:i:s', $raw);
        if (!$parsed) {
            return null;
        }

        return DateTime::createFromPhp($parsed)->toString();
    }

    private function enumOptions(int $userFieldId): array
    {
        if ($userFieldId <= 0) {
            return [];
        }
        $options = [];
        $rows = (new \CUserFieldEnum())->GetList(['SORT' => 'ASC', 'ID' => 'ASC'], ['USER_FIELD_ID' => $userFieldId]);
        while ($row = $rows->Fetch()) {
            $options[] = ['value' => (string)$row['ID'], 'label' => (string)$row['VALUE'], 'default' => ($row['DEF'] ?? 'N') === 'Y'];
        }

        return $options;
    }

    private function statusOptions(string $entityId): array
    {
        $options = [];
        foreach ((array)\CCrmStatus::GetStatusList($entityId) as $id => $label) {
            $options[] = ['value' => (string)$id, 'label' => (string)$label];
        }

        return $options;
    }

    private function currencies(): array
    {
        $options = [];
        foreach ((array)\CCrmCurrencyHelper::PrepareListItems() as $id => $label) {
            $options[] = ['value' => (string)$id, 'label' => (string)$label];
        }

        return $options;
    }

    private function baseCurrency(): string
    {
        return (string)\CCrmCurrency::GetBaseCurrencyID();
    }
}
